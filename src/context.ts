import type { Db } from './db.ts';
import { getMeta } from './db.ts';
import { isOpenItem, openLists, type Fields } from './workstate.ts';

export type ContextOptions = {
  project: string;
  sessionId?: string;
  now?: number;
  maxObservations?: number;
  maxSummaries?: number;
  maxChars?: number;
  liveWindowMs?: number;
  timeZone?: string;
};

export const ICON: Record<string, string> = {
  bugfix: '●',
  feature: '◆',
  refactor: '↻',
  change: '✓',
  discovery: '○',
  decision: '⚖',
  security_alert: '⚠',
  security_note: '⚷',
  sensitive: '⊘',
  gotcha: '!',
};

export const HIDDEN_TYPES = new Set(['skip', 'skip_summary']);

type TimelineRow = { kind: 'obs' | 'sum'; id: number; at: number; type: string; title: string };

export function buildContext(db: Db, opts: ContextOptions): string {
  const now = opts.now ?? Date.now();
  const tz = opts.timeZone;
  const sections: string[] = [`# amem memory for ${opts.project}`];

  const health = healthLine(db, now);
  if (health) sections.push(health);

  const live = liveSessions(db, opts.project, opts.sessionId, now, opts.liveWindowMs ?? 60 * 60_000);
  if (live) sections.push(live);

  const work = openWork(db, opts.project);
  if (work) sections.push(work);

  sections.push(timeline(db, opts.project, opts.maxObservations ?? 40, opts.maxSummaries ?? 10, tz));
  sections.push(
    'Legend: S=request summary ●bugfix ◆feature ↻refactor ✓change ○discovery ⚖decision ⚠security_alert ⚷security_note',
  );

  return fit(sections, opts.maxChars ?? 12_000);
}

// Keeps the header, health and live sessions; trims the timeline from the oldest end.
function fit(sections: string[], maxChars: number): string {
  let text = sections.join('\n\n');
  if (text.length <= maxChars) return text;
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith('## Recent timeline'));
  while (text.length > maxChars && start >= 0 && lines.length > start + 2) {
    lines.splice(start + 1, 1);
    text = lines.join('\n');
  }
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

const STUCK_AFTER_MS = 45 * 60_000;

export function stuckBacklog(db: Db, now: number): { n: number; t: number | null } {
  return db
    .prepare(
      `SELECT count(*) AS n, min(e.created_at_epoch) AS t FROM events e LEFT JOIN sessions s ON s.session_id = e.session_id
       WHERE e.processed_at_epoch IS NULL AND coalesce(s.last_seen_epoch, e.created_at_epoch) < ?`,
    )
    .get(now - STUCK_AFTER_MS) as { n: number; t: number | null };
}

function healthLine(db: Db, now: number): string | null {
  const parts: string[] = [];
  const q = db
    .prepare('SELECT count(*) AS n, min(created_at_epoch) AS oldest FROM events WHERE processed_at_epoch IS NULL')
    .get() as { n: number; oldest: number | null };
  const processor = getMeta<{ at: number }>(db, 'processor_last_success');
  const failure = getMeta<{ at: number; message: string }>(db, 'processor_last_error');
  if (failure && (!processor || failure.at > processor.at)) {
    parts.push(`Memory processor failing (last attempt ${ago(now - failure.at)}): ${failure.message}`);
  }
  // Events of a request still running are normal, however long it runs. Events are stuck only when
  // their session has gone quiet for longer than the idle window plus one catch-up cycle.
  const stuck = stuckBacklog(db, now);
  if (stuck.n > 0 && stuck.t) {
    parts.push(
      processor
        ? `${stuck.n} captured events not yet compressed into memory (oldest ${ago(now - stuck.t)}).`
        : `${stuck.n} captured events waiting; the processor has never run, so they are not in memory yet.`,
    );
  }
  const err = getMeta<{ message: string; at: number }>(db, 'last_hook_error');
  if (err && now - err.at < 24 * 3600_000) parts.push(`Last capture error ${ago(now - err.at)}: ${err.message}`);
  return parts.length ? `Health: ${parts.join(' ')}` : null;
}

function liveSessions(db: Db, project: string, self: string | undefined, now: number, windowMs: number): string | null {
  const rows = db
    .prepare(
      `SELECT session_id, cwd, branch, last_seen_epoch, last_prompt FROM sessions
       WHERE project = ? AND ended_at_epoch IS NULL AND last_seen_epoch >= ? AND session_id != ?
       ORDER BY last_seen_epoch DESC LIMIT 8`,
    )
    .all(project, now - windowMs, self ?? '') as {
    session_id: string;
    cwd: string | null;
    branch: string | null;
    last_seen_epoch: number;
    last_prompt: string | null;
  }[];
  if (rows.length === 0) return null;
  const lines = rows.map((r) => {
    const prompt = r.last_prompt ? ` · last ask: "${oneLine(r.last_prompt, 100)}"` : '';
    return `- ${r.session_id.slice(0, 8)} on ${r.branch ?? 'unknown branch'} in ${r.cwd ?? '?'}, active ${ago(now - r.last_seen_epoch)}${prompt}`;
  });
  return [
    `## Other sessions working in ${project} right now`,
    'They may switch branches or hold uncommitted changes in a shared checkout; use your own worktree before changing branches.',
    ...lines,
  ].join('\n');
}

function openWork(db: Db, project: string): string | null {
  const lists = openLists(db, project).slice(0, 12);
  if (lists.length === 0) return null;
  const out = ['## Open work (work_state)'];
  for (const list of lists) {
    const state = describe(list.state, ['status']);
    out.push(`- ${list.name}${list.state.status ? ` [${String(list.state.status)}]` : ''}${state ? `: ${state}` : ''}`);
    for (const [task, item] of list.items) {
      if (!isOpenItem(item)) continue;
      const details = describe(item, ['task', 'status']);
      out.push(`  - [${String(item.status ?? 'todo')}] ${oneLine(task, 160)}${details ? ` (${details})` : ''}`);
    }
  }
  return out.join('\n');
}

function describe(fields: Fields, skip: string[]): string {
  return Object.entries(fields)
    .filter(([k]) => !skip.includes(k))
    .slice(0, 3)
    .map(([k, v]) => `${k}=${oneLine(typeof v === 'string' ? v : JSON.stringify(v), 160)}`)
    .join('; ');
}

function timeline(db: Db, project: string, maxObs: number, maxSum: number, tz?: string): string {
  const obs = db
    .prepare(
      `SELECT id, created_at_epoch AS at, type, title FROM observations
       WHERE project = ? AND type NOT IN ('skip', 'skip_summary') ORDER BY created_at_epoch DESC LIMIT ?`,
    )
    .all(project, maxObs) as { id: number; at: number; type: string; title: string | null }[];
  const sums = db
    .prepare(
      `SELECT id, created_at_epoch AS at, request FROM summaries
       WHERE project = ? AND request IS NOT NULL ORDER BY created_at_epoch DESC LIMIT ?`,
    )
    .all(project, maxSum) as { id: number; at: number; request: string }[];

  const rows: TimelineRow[] = [
    ...obs
      .filter((o) => !HIDDEN_TYPES.has(o.type))
      .map((o) => ({ kind: 'obs' as const, id: o.id, at: o.at, type: o.type, title: o.title ?? '(untitled)' })),
    ...sums.map((s) => ({ kind: 'sum' as const, id: s.id, at: s.at, type: 'summary', title: s.request })),
  ].sort((a, b) => a.at - b.at || a.id - b.id);

  if (rows.length === 0) return '## Recent timeline\n(no memory recorded for this project yet)';

  const dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: tz });
  const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz });
  const out = ['## Recent timeline (oldest first; fetch details with get_observations([ids]))'];
  let day = '';
  for (const r of rows) {
    const d = dayFmt.format(r.at);
    if (d !== day) {
      out.push(`### ${d}`);
      day = d;
    }
    const t = timeFmt.format(r.at).replace(' AM', 'a').replace(' PM', 'p');
    out.push(
      r.kind === 'sum'
        ? `S${r.id} ${t} ${oneLine(r.title, 220)}`
        : `${r.id} ${t} ${ICON[r.type] ?? '·'} ${oneLine(r.title, 160)}`,
    );
  }
  return out.join('\n');
}

export function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
