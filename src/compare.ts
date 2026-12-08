import { existsSync } from 'node:fs';
import { getMeta, type Db } from './db.ts';
import { redactString } from './redact.ts';

// Side-by-side checks for Phase 3: what claude-mem and amem each recorded over the same window.
// claude-mem's database is only ever attached read-only.

type Counts = { obs: number; sums: number };
export type CompareReport = {
  since: number;
  days: { day: string; claudeMem: Counts; amem: Counts }[];
  sessions: { both: number; onlyClaudeMem: string[]; inProgress: string[]; onlyAmem: string[] };
  health: string[];
  workStatePending: number;
  samples: { session: string; project: string; claudeMem: string[]; amem: string[] }[];
};

function withClaudeMem<T>(db: Db, path: string, fn: () => T): T {
  if (!existsSync(path)) throw new Error(`claude-mem database not found at ${path}`);
  db.prepare('ATTACH DATABASE ? AS cm').run(`file:${encodeURI(path)}?mode=ro`);
  try {
    return fn();
  } finally {
    db.exec('DETACH DATABASE cm');
  }
}

export function compare(db: Db, cmPath: string, opts: { since?: number; samples?: number; now?: number } = {}): CompareReport {
  const now = opts.now ?? Date.now();
  // Default window: from amem's first captured event, when both systems were running.
  const firstEvent = (db.prepare('SELECT min(created_at_epoch) AS t FROM events').get() as { t: number | null }).t;
  const since = opts.since ?? firstEvent ?? now;
  return withClaudeMem(db, cmPath, () => {
    const dayRows = (sql: string) =>
      new Map((db.prepare(sql).all(since) as { day: string; n: number }[]).map((r) => [r.day, r.n]));
    const dayExpr = "strftime('%Y-%m-%d', created_at_epoch / 1000, 'unixepoch', 'localtime')";
    const cmObs = dayRows(`SELECT ${dayExpr} AS day, count(*) AS n FROM cm.observations WHERE created_at_epoch >= ? AND type NOT IN ('skip','skip_summary') GROUP BY day`);
    const cmSum = dayRows(`SELECT ${dayExpr} AS day, count(*) AS n FROM cm.session_summaries WHERE created_at_epoch >= ? GROUP BY day`);
    const amObs = dayRows(`SELECT ${dayExpr} AS day, count(*) AS n FROM observations WHERE created_at_epoch >= ? AND source = 'amem' GROUP BY day`);
    const amSum = dayRows(`SELECT ${dayExpr} AS day, count(*) AS n FROM summaries WHERE created_at_epoch >= ? AND source = 'amem' GROUP BY day`);
    const days = [...new Set([...cmObs.keys(), ...cmSum.keys(), ...amObs.keys(), ...amSum.keys()])].sort().map((day) => ({
      day,
      claudeMem: { obs: cmObs.get(day) ?? 0, sums: cmSum.get(day) ?? 0 },
      amem: { obs: amObs.get(day) ?? 0, sums: amSum.get(day) ?? 0 },
    }));

    // Sessions each system wrote memory for, keyed on Claude Code's session id.
    const cmSessions = new Set(
      (db.prepare(
        `SELECT DISTINCT s.content_session_id AS id FROM cm.observations o JOIN cm.sdk_sessions s ON s.memory_session_id = o.memory_session_id
         WHERE o.created_at_epoch >= ? AND o.type NOT IN ('skip','skip_summary')`,
      ).all(since) as { id: string }[]).map((r) => r.id),
    );
    const amSessions = new Set(
      (db.prepare("SELECT DISTINCT session_id AS id FROM observations WHERE created_at_epoch >= ? AND source = 'amem' AND session_id IS NOT NULL").all(since) as { id: string }[]).map((r) => r.id),
    );
    // A session amem never captured (started before its hooks, or the observer's own) is not a gap.
    const captured = new Set((db.prepare('SELECT session_id AS id FROM sessions').all() as { id: string }[]).map((r) => r.id));
    // claude-mem writes during a request; amem waits for it to end. Unprocessed events mean "not yet", not a gap.
    const pending = new Set((db.prepare('SELECT DISTINCT session_id AS id FROM events WHERE processed_at_epoch IS NULL').all() as { id: string }[]).map((r) => r.id));
    const missing = [...cmSessions].filter((s) => !amSessions.has(s) && captured.has(s));
    const onlyClaudeMem = missing.filter((s) => !pending.has(s));
    const inProgress = missing.filter((s) => pending.has(s));
    const onlyAmem = [...amSessions].filter((s) => !cmSessions.has(s));
    const both = [...amSessions].filter((s) => cmSessions.has(s));

    const health: string[] = [];
    const backlog = db.prepare('SELECT count(*) AS n, min(created_at_epoch) AS t FROM events WHERE processed_at_epoch IS NULL').get() as { n: number; t: number | null };
    health.push(`unprocessed events: ${backlog.n}${backlog.t ? ` (oldest ${Math.round((now - backlog.t) / 60_000)} min)` : ''}`);
    const ok = getMeta<{ at: number }>(db, 'processor_last_success');
    const bad = getMeta<{ at: number; message: string; consecutive: number }>(db, 'processor_last_error');
    health.push(`processor last success: ${ok ? new Date(ok.at).toLocaleString() : 'never'}`);
    if (bad && (!ok || bad.at > ok.at)) health.push(`processor FAILING ×${bad.consecutive}: ${bad.message}`);
    const skipped = getMeta<number[]>(db, 'processor_skipped_turns') ?? [];
    if (skipped.length) health.push(`requests set aside after bad model output: ${skipped.length}`);
    const hookErr = getMeta<{ at: number; message: string }>(db, 'last_hook_error');
    if (hookErr && hookErr.at >= since) health.push(`last hook error ${new Date(hookErr.at).toLocaleString()}: ${hookErr.message}`);

    const workStatePending = (db.prepare(
      'SELECT count(*) AS n FROM cm.work_state_entries c WHERE NOT EXISTS (SELECT 1 FROM work_state_entries w WHERE w.project = c.project AND w.list_name = c.list_name AND w.created_at_epoch = c.created_at_epoch)',
    ).get() as { n: number }).n;

    const sampleCount = Math.max(0, Math.trunc(opts.samples ?? 0));
    const samples = (sampleCount ? both.slice(-sampleCount) : []).map((session) => {
      const cm = (db.prepare(
        `SELECT o.title FROM cm.observations o JOIN cm.sdk_sessions s ON s.memory_session_id = o.memory_session_id
         WHERE s.content_session_id = ? AND o.created_at_epoch >= ? AND o.type NOT IN ('skip','skip_summary') ORDER BY o.id`,
      ).all(session, since) as { title: string | null }[]).map((r) => redactString(r.title ?? '(untitled)'));
      const am = db.prepare("SELECT project, title FROM observations WHERE session_id = ? AND created_at_epoch >= ? AND source = 'amem' ORDER BY id").all(session, since) as { project: string; title: string }[];
      return { session, project: am[0]?.project ?? '?', claudeMem: cm, amem: am.map((r) => r.title) };
    });

    return { since, days, sessions: { both: both.length, onlyClaudeMem, inProgress, onlyAmem }, health, workStatePending, samples };
  });
}

export function renderCompare(r: CompareReport): string {
  const out = [`Side-by-side since ${new Date(r.since).toLocaleString()}`, '', 'day          claude-mem obs/sum   amem obs/sum'];
  for (const d of r.days) {
    out.push(`${d.day}   ${String(d.claudeMem.obs).padStart(8)} / ${String(d.claudeMem.sums).padEnd(6)}  ${String(d.amem.obs).padStart(6)} / ${d.amem.sums}`);
  }
  out.push(
    '',
    `sessions with memory in both: ${r.sessions.both}`,
    `captured by amem but memory only in claude-mem: ${r.sessions.onlyClaudeMem.length}${r.sessions.onlyClaudeMem.length ? ` (${r.sessions.onlyClaudeMem.map((s) => s.slice(0, 8)).join(', ')})` : ''}`,
    `only in claude-mem so far, request still in progress: ${r.sessions.inProgress.length}`,
    `memory only in amem: ${r.sessions.onlyAmem.length}${r.sessions.onlyAmem.length ? ` (${r.sessions.onlyAmem.map((s) => s.slice(0, 8)).join(', ')})` : ''}`,
    `claude-mem work-state entries not yet in amem: ${r.workStatePending} (copied at cutover by sync-work-state)`,
    '',
    'health:',
    ...r.health.map((h) => `- ${h}`),
  );
  for (const s of r.samples) {
    out.push('', `session ${s.session.slice(0, 8)} (${s.project})`, '  claude-mem:', ...s.claudeMem.map((t) => `    - ${t}`), '  amem:', ...s.amem.map((t) => `    - ${t}`));
  }
  return out.join('\n');
}

// Copies claude-mem work-state entries amem does not have yet (written there during the side-by-side
// week). They get fresh ids: work-state ids are never referenced, and claude-mem's new ids overlap amem's.
// An entry counts as present when project, list and timestamp match, so re-running copies nothing twice.
export function syncWorkState(db: Db, cmPath: string): number {
  return withClaudeMem(db, cmPath, () => {
    db.function('amem_redact', { deterministic: true }, (v) => (typeof v === 'string' ? redactString(v) : v));
    const r = db.prepare(
      `INSERT INTO work_state_entries (project, list_name, fields, created_at_epoch, source)
       SELECT c.project, c.list_name, amem_redact(c.fields), c.created_at_epoch, 'claude-mem'
       FROM cm.work_state_entries c
       WHERE NOT EXISTS (SELECT 1 FROM work_state_entries w WHERE w.project = c.project AND w.list_name = c.list_name AND w.created_at_epoch = c.created_at_epoch)
       ORDER BY c.id`,
    ).run();
    return Number(r.changes);
  });
}
