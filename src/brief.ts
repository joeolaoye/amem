import { getMeta, setMeta, type Db } from './db.ts';
import { redactString } from './redact.ts';
import { ObserverError, type Observer } from './observer.ts';
import { acquireLock, backoffMs, releaseLock } from './processor.ts';

// The project brief: everything amem remembers about one project, compressed into a page that a
// new session reads first. The model rebuilds it from the current brief plus the records written
// since, so memory from many sessions ends up in one place instead of a long scattered timeline.
// The records themselves stay in their tables and remain searchable; the brief only summarises.

export type Brief = {
  overview: string;
  architecture: string[];
  decisions: string[];
  gotchas: string[];
  conventions: string[];
  open_work: string[];
  recent: string[];
};

export type BriefRow = {
  id: number;
  project: string;
  brief: Brief;
  through_obs_id: number;
  through_sum_id: number;
  since_epoch: number;
  folded: number;
  created_at_epoch: number;
};

// label, most items kept, longest item allowed
const SECTIONS = {
  architecture: ['How it works', 12, 300],
  decisions: ['Decisions', 20, 300],
  gotchas: ['Gotchas', 20, 300],
  conventions: ['Conventions', 10, 300],
  open_work: ['Open work', 15, 300],
  recent: ['Recent', 14, 240],
} as const;
type Section = keyof typeof SECTIONS;
const SECTION_KEYS = Object.keys(SECTIONS) as Section[];

const OVERVIEW_MAX = 700;
// A brief has to fit next to the rest of the session-start context.
export const BRIEF_MAX_CHARS = 5_000;
// When a brief is over that, these sections lose their last items first, in turn.
const TRIM_ORDER: Section[] = ['recent', 'architecture', 'gotchas', 'open_work', 'conventions', 'decisions'];

const item = (s: Section) => ({ type: 'array', maxItems: SECTIONS[s][1], items: { type: 'string' } });
export const BRIEF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['overview', ...SECTION_KEYS],
  properties: {
    overview: { type: 'string' },
    architecture: item('architecture'),
    decisions: item('decisions'),
    gotchas: item('gotchas'),
    conventions: item('conventions'),
    open_work: item('open_work'),
    recent: item('recent'),
  },
} as const;

export const BRIEF_PROMPT = `You keep the project brief for a software project: the memory of many AI coding sessions compressed into one page. A new session reads it before anything else, so it must carry what still matters about the project and nothing else.

You are given the current brief (if there is one) and memory from requests that are not in it yet: request summaries and observations (findings, decisions, bug fixes, gotchas). Merge the new material into the brief.

Keep what someone starting work in this project in a month would still need: how the project is built and why, decisions and their reasons, traps, conventions, and work that is still open. Drop what is finished and forgettable: routine reads, retries, one-off debugging steps, and anything the brief already says.
- A newer decision replaces the one it contradicts. Work that is finished leaves open_work. A fact recorded in several sessions appears once.
- Items marked "saved by the user" are notes the developer chose to keep: never drop them.
- Date decisions, gotchas and recent items (YYYY-MM-DD). State only what the material shows and mark anything uncertain as such.
- Never copy secrets, tokens, passwords or personal data.

Sections:
- overview: 1-3 sentences on what the project is and its main parts.
- architecture: what a newcomer needs to find their way (where things live, how the parts fit, commands, external services). One fact per item.
- decisions: "<decision> — <reason> (YYYY-MM-DD)". Most important first.
- gotchas: "<trap> and what it costs (YYYY-MM-DD)". Most important first.
- conventions: naming, structure, workflow and style rules the project follows.
- open_work: unfinished threads and next steps, one per item.
- recent: "YYYY-MM-DD: what was done", one item per day or piece of work. Keep two weeks at most; older work belongs in the other sections or is dropped.

Plain English, about ${BRIEF_MAX_CHARS} characters in all. An empty section is fine, and so is an empty brief when nothing is worth keeping.`;

// ---- output -----------------------------------------------------------------------------------

// The CLI validates against the schema, but output is still checked before it is stored.
export function parseBrief(raw: unknown): Brief {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ObserverError('bad_output', 'brief output is not an object');
  const x = raw as Record<string, unknown>;
  const text = (v: unknown, max: number): string => {
    const s = redactString(typeof v === 'string' ? v.trim() : '');
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };
  const list = (k: Section): string[] =>
    Array.isArray(x[k]) ? (x[k] as unknown[]).filter((s): s is string => typeof s === 'string').map((s) => text(s, SECTIONS[k][2])).filter(Boolean).slice(0, SECTIONS[k][1]) : [];
  return capBrief({
    overview: text(x.overview, OVERVIEW_MAX),
    architecture: list('architecture'),
    decisions: list('decisions'),
    gotchas: list('gotchas'),
    conventions: list('conventions'),
    open_work: list('open_work'),
    recent: list('recent'),
  });
}

// An over-long brief is cut here rather than by whoever reads it.
function capBrief(b: Brief): Brief {
  const out: Brief = { overview: b.overview, architecture: [...b.architecture], decisions: [...b.decisions], gotchas: [...b.gotchas], conventions: [...b.conventions], open_work: [...b.open_work], recent: [...b.recent] };
  const size = () => out.overview.length + SECTION_KEYS.reduce((n, k) => n + out[k].reduce((m, s) => m + s.length + 3, 0), 0);
  for (let i = 0; size() > BRIEF_MAX_CHARS && SECTION_KEYS.some((k) => out[k].length); i++) out[TRIM_ORDER[i % TRIM_ORDER.length]!]!.pop();
  return out;
}

export function hasBriefContent(b: Brief): boolean {
  return !!b.overview || SECTION_KEYS.some((k) => b[k].length > 0);
}

export function renderBrief(b: Brief): string {
  const out: string[] = [];
  if (b.overview) out.push(`What it is: ${b.overview}`);
  for (const k of SECTION_KEYS) {
    if (b[k].length) out.push(`${SECTIONS[k][0]}:`, ...b[k].map((s) => `- ${s}`));
  }
  return out.join('\n');
}

// ---- state ------------------------------------------------------------------------------------

export function currentBrief(db: Db, project: string): BriefRow | null {
  const row = db
    .prepare('SELECT * FROM briefs WHERE project = ? ORDER BY id DESC LIMIT 1')
    .get(project) as (Omit<BriefRow, 'brief'> & { brief: string }) | undefined;
  return row ? { ...row, brief: JSON.parse(row.brief) as Brief } : null;
}

export type Pending = { project: string; records: number; oldestAt: number | null };

// Records of each project that no brief has folded in yet.
export function pendingBriefs(db: Db): Map<string, Pending> {
  const out = new Map<string, Pending>();
  const add = (sql: string) => {
    for (const r of db.prepare(sql).all() as { project: string; n: number; oldest: number | null }[]) {
      const p = out.get(r.project) ?? { project: r.project, records: 0, oldestAt: null };
      p.records += r.n;
      if (r.oldest !== null && (p.oldestAt === null || r.oldest < p.oldestAt)) p.oldestAt = r.oldest;
      out.set(r.project, p);
    }
  };
  const latest = 'SELECT project, through_obs_id, through_sum_id FROM briefs WHERE id IN (SELECT max(id) FROM briefs GROUP BY project)';
  add(`WITH latest AS (${latest}) SELECT o.project, count(*) AS n, min(o.created_at_epoch) AS oldest FROM observations o LEFT JOIN latest l ON l.project = o.project
       WHERE o.type NOT IN ('skip','skip_summary') AND o.id > coalesce(l.through_obs_id, 0) GROUP BY o.project`);
  add(`WITH latest AS (${latest}) SELECT s.project, count(*) AS n, min(s.created_at_epoch) AS oldest FROM summaries s LEFT JOIN latest l ON l.project = s.project
       WHERE s.request IS NOT NULL AND s.id > coalesce(l.through_sum_id, 0) GROUP BY s.project`);
  return out;
}

export type BriefFailure = { at: number; message: string; consecutive: number; next_attempt_at: number };

export function briefHealth(db: Db): { lastSuccessAt: number | null; failing: boolean; error: BriefFailure | null } {
  const ok = getMeta<{ at: number }>(db, 'brief_last_success');
  const bad = getMeta<BriefFailure>(db, 'brief_last_error');
  return { lastSuccessAt: ok?.at ?? null, failing: !!bad && (!ok || bad.at > ok.at), error: bad ?? null };
}

// ---- material ---------------------------------------------------------------------------------

type Mat = { lines: string[]; folded: number; throughObs: number; throughSum: number; since: number; sampled: boolean };
type Sized = { chars: number; at: number };

const DURABLE = "('decision','gotcha','security_alert','security_note')";
const HIDDEN = "('skip','skip_summary')";

function flat(s: string | null, max: number): string {
  const v = (s ?? '').replace(/\s+/g, ' ').trim();
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}

// Dates are local: a brief says "2026-12-11" for work done that evening, not the UTC date.
export function localDay(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function strings(json: unknown): string[] {
  try {
    const v = JSON.parse(String(json ?? '[]')) as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

type SumRow = { id: number; created_at_epoch: number; request: string | null; investigated: string | null; learned: string | null; completed: string | null; next_steps: string | null };
type ObsRow = { id: number; created_at_epoch: number; type: string; title: string | null; subtitle: string | null; narrative: string | null; facts: string | null; source: string };

const SUM_COLS = 'id, created_at_epoch, request, investigated, learned, completed, next_steps';
const OBS_COLS = 'id, created_at_epoch, type, title, subtitle, narrative, facts, source';
// A saved note keeps its text in narrative; the title is only the first 100 characters of it.
const NOTE_MAX = 1_200;

function summaryLine(r: SumRow): string {
  const parts = [`REQUEST ${flat(r.request, 300)}`];
  for (const [k, label] of [['investigated', 'looked at'], ['learned', 'learned'], ['completed', 'completed'], ['next_steps', 'next']] as const) {
    const v = flat(r[k], 220);
    if (v) parts.push(`${label}: ${v}`);
  }
  return `[${localDay(r.created_at_epoch)}] ${parts.join(' | ')}`;
}

function observationLine(r: ObsRow): string {
  const facts = strings(r.facts).slice(0, 3).map((f) => flat(f, 160)).filter(Boolean);
  const sub = flat(r.subtitle, 120);
  // A saved note's body is its content; without it the model only sees the first 100 characters.
  const note = r.source === 'manual' ? flat(redactString(r.narrative ?? ''), NOTE_MAX) : '';
  return `[${localDay(r.created_at_epoch)}] ${r.type}: ${flat(r.title, 160)}${sub ? ` — ${sub}` : ''}${note ? ` | note: ${note}` : ''}${facts.length ? ` | facts: ${facts.join('; ')}` : ''}${r.source === 'manual' ? ' [saved by the user]' : ''}`;
}

// Takes the whole list when it fits. Otherwise it keeps the newest items and spreads the rest of
// the budget evenly over the older ones, so a long history is sampled from end to end.
function sample<T extends Sized>(rows: T[], budget: number, keepNewest: number): T[] {
  let used = rows.reduce((n, r) => n + r.chars, 0);
  if (used <= budget) return rows;
  const newest = rows.slice(-keepNewest);
  used = newest.reduce((n, r) => n + r.chars, 0);
  const older = rows.slice(0, -keepNewest);
  if (!older.length) return newest;
  const avg = older.reduce((n, r) => n + r.chars, 0) / older.length;
  const count = Math.min(older.length, Math.floor((budget - used) / avg));
  const picked = new Set<number>();
  for (let i = 0; i < count; i++) picked.add(Math.round((i * (older.length - 1)) / Math.max(1, count - 1)));
  const out = [...newest];
  for (const i of picked) {
    const r = older[i]!;
    if (used + r.chars > budget && out.length > newest.length) break;
    out.push(r);
    used += r.chars;
  }
  return out.sort((a, b) => a.at - b.at);
}

// No brief yet. The first one is built from a sample of the whole history, in four pools so no
// kind of memory crowds out another: request summaries (what was asked and completed), decisions,
// gotchas and security notes (the parts that stay relevant for months), notes the developer saved
// (always kept, never sampled away), then every other finding.
function coldStart(db: Db, project: string, maxChars: number): Mat | null {
  const maxObs = (db.prepare(`SELECT max(id) AS n FROM observations WHERE project = ? AND type NOT IN ${HIDDEN}`).get(project) as { n: number | null }).n;
  const maxSum = (db.prepare('SELECT max(id) AS n FROM summaries WHERE project = ? AND request IS NOT NULL').get(project) as { n: number | null }).n;
  if (maxObs === null && maxSum === null) return null;
  const first = (sql: string) => (db.prepare(sql).get(project) as { n: number | null }).n;
  const since = Math.min(
    first(`SELECT min(created_at_epoch) AS n FROM observations WHERE project = ? AND type NOT IN ${HIDDEN}`) ?? Infinity,
    first('SELECT min(created_at_epoch) AS n FROM summaries WHERE project = ? AND request IS NOT NULL') ?? Infinity,
  );

  const pick = (sql: string) => (
    db.prepare(sql).all(project, maxObs ?? 0) as ObsRow[]
  ).map((r) => ({ r, id: r.id, at: r.created_at_epoch, chars: observationLine(r).length }));
  const sums = (db.prepare(`SELECT ${SUM_COLS} FROM summaries WHERE project = ? AND id <= ? AND request IS NOT NULL ORDER BY id`).all(project, maxSum ?? 0) as SumRow[])
    .map((r) => ({ r, id: r.id, at: r.created_at_epoch, chars: summaryLine(r).length }));
  const durable = pick(`SELECT ${OBS_COLS} FROM observations WHERE project = ? AND id <= ? AND type IN ${DURABLE} AND source != 'manual' ORDER BY id`);
  const rest = pick(`SELECT ${OBS_COLS} FROM observations WHERE project = ? AND id <= ? AND type NOT IN ${DURABLE} AND type NOT IN ${HIDDEN} AND source != 'manual' ORDER BY id`);
  const saved = pick(`SELECT ${OBS_COLS} FROM observations WHERE project = ? AND id <= ? AND source = 'manual' ORDER BY id`);

  const pickedSums = sample(sums, Math.floor(maxChars * 0.4), 12);
  let used = pickedSums.reduce((n, x) => n + x.chars, 0);
  // Every saved note goes in: the high-water mark below covers the whole history, so one left out
  // here would never be folded into a later brief.
  const pickedSaved = saved;
  used += pickedSaved.reduce((n, x) => n + x.chars, 0);
  const pickedDurable = sample(durable, Math.floor(maxChars * 0.3), 8);
  used += pickedDurable.reduce((n, x) => n + x.chars, 0);
  const pickedRest = sample(rest, Math.max(0, maxChars - used), 12);

  const lines = [
    ...pickedSums.map((x) => ({ at: x.at, line: summaryLine(x.r) })),
    ...pickedSaved.map((x) => ({ at: x.at, line: observationLine(x.r) })),
    ...pickedDurable.map((x) => ({ at: x.at, line: observationLine(x.r) })),
    ...pickedRest.map((x) => ({ at: x.at, line: observationLine(x.r) })),
  ].sort((a, b) => a.at - b.at);
  return { lines: lines.map((x) => x.line), folded: lines.length, throughObs: maxObs ?? 0, throughSum: maxSum ?? 0, since, sampled: true };
}

// Everything written since the current brief. Summaries carry the most per character, so they go
// first with up to half the budget; observations fill the rest. What does not fit this time stays
// pending for the next run.
function sinceLast(db: Db, project: string, cur: BriefRow, maxChars: number): Mat | null {
  const sums = (
    db.prepare(`SELECT ${SUM_COLS} FROM summaries WHERE project = ? AND id > ? AND request IS NOT NULL ORDER BY id`).all(project, cur.through_sum_id) as SumRow[]
  ).map((r) => ({ id: r.id, at: r.created_at_epoch, line: summaryLine(r) }));
  const obs = (
    db.prepare(`SELECT ${OBS_COLS} FROM observations WHERE project = ? AND id > ? AND type NOT IN ${HIDDEN} ORDER BY id`).all(project, cur.through_obs_id) as ObsRow[]
  ).map((r) => ({ id: r.id, at: r.created_at_epoch, line: observationLine(r) }));
  if (!sums.length && !obs.length) return null;

  const take = <T extends { line: string }>(rows: T[], room: number): T[] => {
    const out: T[] = [];
    let used = 0;
    for (const r of rows) {
      // The first row is taken however long it is, or a single oversized record would never be folded in.
      if (out.length && used + r.line.length > room) break;
      out.push(r);
      used += r.line.length;
    }
    return out;
  };
  const pickedSums = take(sums, Math.floor(maxChars / 2));
  const used = pickedSums.reduce((n, r) => n + r.line.length, 0);
  const pickedObs = take(obs, maxChars - used);
  const lines = [...pickedSums, ...pickedObs].sort((a, b) => a.at - b.at || a.id - b.id);
  return {
    lines: lines.map((x) => x.line),
    folded: lines.length,
    throughSum: pickedSums.length ? pickedSums[pickedSums.length - 1]!.id : cur.through_sum_id,
    throughObs: pickedObs.length ? pickedObs[pickedObs.length - 1]!.id : cur.through_obs_id,
    since: cur.since_epoch,
    sampled: false,
  };
}

function promptFor(project: string, cur: BriefRow | null, mat: Mat, now: number): string {
  const current = cur ? renderBrief(cur.brief) : '';
  return [
    `Project: ${project}`,
    `Today: ${localDay(now)}`,
    '',
    cur
      ? `CURRENT BRIEF (written ${localDay(cur.created_at_epoch)}; none of the memory below is in it yet):\n${current || '(empty: it says nothing yet)'}`
      : 'CURRENT BRIEF: none yet. Write the first brief for this project.',
    '',
    mat.sampled
      ? `NEW MEMORY (${mat.folded} records: a sample spread across the whole history of this project, with the most recent work in most detail; oldest first):`
      : `NEW MEMORY (${mat.folded} records written since the current brief; oldest first):`,
    ...mat.lines,
  ].join('\n');
}

// ---- run --------------------------------------------------------------------------------------

export type BriefOptions = {
  observer: Observer;
  now?: number;
  force?: boolean;
  project?: string;
  minRecords?: number;
  catchUpMs?: number;
  chars?: number;
  maxProjects?: number;
};

export type BriefRefresh = { status: 'done' | 'locked' | 'backoff' | 'failed' | 'disabled'; updated: string[]; pending: number; error?: string };

// Each refresh costs one model call per project, so a project waits for enough new memory.
const DEFAULT_MIN_RECORDS = 12;
// ... or for its oldest new record to be this old, so a project that stopped mid-way is not left behind.
const DEFAULT_CATCH_UP_MS = 6 * 3600_000;
const DEFAULT_CHARS = 36_000;
const MAX_PROJECTS = 4;

export function dueBriefs(db: Db, opts: Pick<BriefOptions, 'now' | 'force' | 'project' | 'minRecords' | 'catchUpMs'> = {}): string[] {
  const now = opts.now ?? Date.now();
  const minRecords = opts.minRecords ?? DEFAULT_MIN_RECORDS;
  const catchUpMs = opts.catchUpMs ?? DEFAULT_CATCH_UP_MS;
  return [...pendingBriefs(db).values()]
    .filter((p) => !opts.project || p.project === opts.project)
    .filter((p) => (opts.force ? p.records > 0 : p.records >= minRecords || (p.oldestAt !== null && now - p.oldestAt >= catchUpMs)))
    .sort((a, b) => (a.oldestAt ?? Infinity) - (b.oldestAt ?? Infinity)) // longest waiting first
    .map((p) => p.project);
}

async function fold(db: Db, project: string, opts: BriefOptions, now: number): Promise<boolean> {
  const cur = currentBrief(db, project);
  const maxChars = opts.chars ?? DEFAULT_CHARS;
  const mat = cur ? sinceLast(db, project, cur, maxChars) : coldStart(db, project, maxChars);
  if (!mat) return false;
  const raw = await opts.observer({ system: BRIEF_PROMPT, prompt: promptFor(project, cur, mat, now), schema: BRIEF_SCHEMA });
  const brief = parseBrief(raw);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO briefs(project, brief, through_obs_id, through_sum_id, since_epoch, folded, created_at_epoch) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      project, JSON.stringify(brief), mat.throughObs, mat.throughSum, mat.since, mat.folded, now,
    );
    // Older versions are never referenced; a few are kept for inspection.
    db.prepare('DELETE FROM briefs WHERE project = ? AND id NOT IN (SELECT id FROM briefs WHERE project = ? ORDER BY id DESC LIMIT 5)').run(project, project);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return true;
}

// Brings the briefs of the projects that are due up to date. Shares the processor's lock, so it
// never runs against a processor run. A failure leaves the current briefs in use and the new
// records waiting; it backs off like the processor and never blocks processing.
export async function refreshBriefs(db: Db, opts: BriefOptions): Promise<BriefRefresh> {
  const now = opts.now ?? Date.now();
  if (process.env.AMEM_BRIEF === '0') return { status: 'disabled', updated: [], pending: 0 };
  const health = briefHealth(db);
  const failing = health.failing ? health.error! : null;
  if (failing && !opts.force && now < failing.next_attempt_at) {
    return { status: 'backoff', updated: [], pending: pendingBriefs(db).size, error: failing.message };
  }
  if (!acquireLock()) return { status: 'locked', updated: [], pending: pendingBriefs(db).size };
  try {
    const updated: string[] = [];
    for (const project of dueBriefs(db, { ...opts, now }).slice(0, opts.maxProjects ?? MAX_PROJECTS)) {
      try {
        if (await fold(db, project, opts, now)) updated.push(project);
      } catch (e) {
        const message = redactString(e instanceof Error ? e.message : String(e)).slice(0, 400);
        const consecutive = failing ? failing.consecutive + 1 : 1;
        setMeta(db, 'brief_last_error', { at: now, message, consecutive, next_attempt_at: now + backoffMs(consecutive) } satisfies BriefFailure);
        return { status: 'failed', updated, pending: pendingBriefs(db).size, error: message };
      }
    }
    if (updated.length || failing) setMeta(db, 'brief_last_success', { at: now, projects: updated });
    return { status: 'done', updated, pending: pendingBriefs(db).size };
  } finally {
    releaseLock();
  }
}
