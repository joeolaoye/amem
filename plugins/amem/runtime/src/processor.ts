import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { amemHome, getMeta, setMeta, type Db } from './db.ts';
import { redactString } from './redact.ts';
import { ObserverError, type Observer } from './observer.ts';

type EventRow = {
  id: number;
  session_id: string;
  event: string;
  project: string;
  tool_name: string | null;
  agent_id: string | null;
  payload: string;
  created_at_epoch: number;
};

export type Turn = { sessionId: string; project: string; events: EventRow[]; closed: boolean };

export type ProcessOptions = {
  observer: Observer;
  now?: number;
  maxTurns?: number;
  idleMs?: number;
  chunkChars?: number;
  force?: boolean;
};

export type ProcessResult = {
  status: 'done' | 'locked' | 'backoff' | 'failed';
  turns: number;
  observations: number;
  summaries: number;
  skipped: number;
  remaining: number;
  error?: string;
};

const OBSERVATION_TYPES = [
  'discovery', 'bugfix', 'feature', 'refactor', 'change', 'decision', 'security_alert', 'security_note', 'gotcha',
] as const;

const TURN_END = new Set(['Stop', 'SessionEnd']);
const SUBSTANTIVE = new Set(['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SubagentStop']);

export const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['observations', 'summary'],
  properties: {
    observations: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'title', 'subtitle', 'narrative', 'facts', 'concepts', 'files_read', 'files_modified'],
        properties: {
          type: { type: 'string', enum: [...OBSERVATION_TYPES] },
          title: { type: 'string' },
          subtitle: { type: 'string' },
          narrative: { type: 'string' },
          facts: { type: 'array', items: { type: 'string' } },
          concepts: { type: 'array', items: { type: 'string' } },
          files_read: { type: 'array', items: { type: 'string' } },
          files_modified: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    summary: {
      type: 'object',
      additionalProperties: false,
      required: ['request', 'investigated', 'learned', 'completed', 'next_steps'],
      properties: {
        request: { type: 'string' },
        investigated: { type: 'string' },
        learned: { type: 'string' },
        completed: { type: 'string' },
        next_steps: { type: 'string' },
      },
    },
  },
} as const;

export const SYSTEM_PROMPT = `You are the memory observer for a developer's AI coding sessions. You read a log of one request in a session (the user's prompt, the tool calls the assistant made, and its final message) and record what a future session would need to know.

Write observations only for things worth remembering later: what was found in the code or systems, decisions and why, bugs and their causes, changes made, gotchas, security findings. Skip routine reads, retries and chatter. Zero observations is fine for a trivial request. Use at most 8.

Each observation:
- type: discovery (learned how something works), bugfix, feature, refactor, change (config, docs, git, PRs, tickets), decision (a choice and its reason), security_alert (a real risk found), security_note (security-relevant fact), gotcha (a trap that cost time).
- title: one plain sentence, at most 14 words, stating the point itself, not "Investigated X".
- subtitle: one short clause of context.
- narrative: 2-4 sentences.
- facts: short standalone statements, each checkable against the log. Include file paths, ids, PR numbers, commands and numbers exactly as they appear.
- concepts: 1-4 lowercase tags (e.g. how-it-works, gotcha, pattern, trade-off, problem-solution, why-it-exists).
- files_read / files_modified: paths from the log.

summary: what was asked (request), what was looked at (investigated), what was learned, what was completed, and next_steps (what is still open). Use "" for a field with nothing to say.

Rules: state only what the log shows; mark anything uncertain as such. Never copy secrets, tokens, passwords or personal data into the output. Write plain English.`;

// ---- lock -------------------------------------------------------------------------------------

const LOCK_STALE_MS = 20 * 60_000;

function lockPath(): string {
  return join(amemHome(), 'process.lock');
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function acquireLock(): boolean {
  const path = lockPath();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(path, 'utf8').trim());
      const age = Date.now() - statSync(path).mtimeMs;
      if (pid && pidAlive(pid) && age < LOCK_STALE_MS) return false;
      unlinkSync(path); // holder died or hung: take over
    }
  }
  return false;
}

export function releaseLock(): void {
  const path = lockPath();
  if (existsSync(path) && readFileSync(path, 'utf8').trim() === String(process.pid)) unlinkSync(path);
}

// ---- turns ------------------------------------------------------------------------------------

// Splits each session's unprocessed events into turns: a turn starts at a user prompt and is
// closed by Stop/SessionEnd, or by going idle (the session crashed or was closed mid-turn).
export function collectTurns(db: Db, now: number, idleMs: number): Turn[] {
  const rows = db
    .prepare('SELECT id, session_id, event, project, tool_name, agent_id, payload, created_at_epoch FROM events WHERE processed_at_epoch IS NULL ORDER BY id')
    .all() as EventRow[];
  const bySession = new Map<string, EventRow[]>();
  for (const r of rows) {
    const list = bySession.get(r.session_id) ?? [];
    list.push(r);
    bySession.set(r.session_id, list);
  }
  const turns: Turn[] = [];
  for (const [sessionId, events] of bySession) {
    let current: EventRow[] = [];
    const flush = (closed: boolean) => {
      if (current.length) turns.push({ sessionId, project: current[current.length - 1]!.project, events: current, closed });
      current = [];
    };
    for (const e of events) {
      if (e.event === 'UserPromptSubmit' && current.some((c) => SUBSTANTIVE.has(c.event))) flush(true);
      current.push(e);
      if (TURN_END.has(e.event)) flush(true);
    }
    const last = current[current.length - 1];
    flush(!!last && now - last.created_at_epoch >= idleMs);
  }
  return turns.filter((t) => t.closed).sort((a, b) => a.events[0]!.id - b.events[0]!.id);
}

// ---- rendering --------------------------------------------------------------------------------

function clip(s: string, max: number): string {
  const flat = s.replace(/\n{3,}/g, '\n\n').trim();
  return flat.length > max ? `${flat.slice(0, max)} …[+${flat.length - max} chars]` : flat;
}

function compact(value: unknown, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return clip(value, max);
  if (typeof value === 'object') {
    // Edit/Write responses repeat the whole file; keep only what changed.
    const { originalFile: _o, structuredPatch: _s, content, ...rest } = value as Record<string, unknown>;
    const body = typeof content === 'string' ? `${JSON.stringify(rest)} content: ${content}` : JSON.stringify(rest);
    return clip(body, max);
  }
  return String(value);
}

export function renderEvent(e: EventRow): string | null {
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(e.payload) as Record<string, unknown>;
  } catch {
    return null;
  }
  const who = e.agent_id ? ` (subagent ${String(p.agent_type ?? e.agent_id)})` : '';
  switch (e.event) {
    case 'UserPromptSubmit':
      return `USER PROMPT: ${clip(String(p.prompt ?? ''), 4000)}`;
    case 'PostToolUse':
      return `TOOL ${e.tool_name}${who}\n  input: ${compact(p.tool_input, 800)}\n  output: ${compact(p.tool_response, 1500)}`;
    case 'PostToolUseFailure':
      return `TOOL FAILED ${e.tool_name}${who}\n  input: ${compact(p.tool_input, 800)}\n  error: ${compact(p.error, 800)}`;
    case 'SubagentStop':
      return `SUBAGENT FINISHED ${String(p.agent_type ?? '')}: ${clip(String(p.last_assistant_message ?? ''), 1500)}`;
    case 'Stop':
      return `ASSISTANT FINAL MESSAGE: ${clip(String(p.last_assistant_message ?? ''), 4000)}`;
    case 'SessionEnd':
      return 'SESSION ENDED';
    default:
      return null; // SessionStart, SubagentStart, PreCompact: no content of their own
  }
}

// Breaks a long turn into pieces that fit one model call, keeping event order.
export function chunkTurn(lines: string[], maxChars: number): string[] {
  const chunks: string[] = [];
  let cur = '';
  for (const line of lines) {
    if (cur && cur.length + line.length + 2 > maxChars) {
      chunks.push(cur);
      cur = '';
    }
    cur += (cur ? '\n\n' : '') + clip(line, maxChars);
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// ---- model output -----------------------------------------------------------------------------

type Obs = { type: string; title: string; subtitle: string; narrative: string; facts: string[]; concepts: string[]; files_read: string[]; files_modified: string[] };
type Summary = { request: string; investigated: string; learned: string; completed: string; next_steps: string };

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(redactString) : [];
}

// The CLI validates against the schema, but output is still checked before it is stored.
export function parseOutput(raw: unknown): { observations: Obs[]; summary: Summary } {
  if (!raw || typeof raw !== 'object') throw new ObserverError('bad_output', 'observer output is not an object');
  const r = raw as { observations?: unknown; summary?: unknown };
  const obsIn = Array.isArray(r.observations) ? r.observations : [];
  const observations: Obs[] = [];
  for (const o of obsIn.slice(0, 8)) {
    if (!o || typeof o !== 'object') continue;
    const x = o as Record<string, unknown>;
    const title = typeof x.title === 'string' ? x.title.trim() : '';
    if (!title) continue;
    const type = (OBSERVATION_TYPES as readonly string[]).includes(String(x.type)) ? String(x.type) : 'discovery';
    observations.push({
      type,
      title: redactString(title),
      subtitle: redactString(String(x.subtitle ?? '')),
      narrative: redactString(String(x.narrative ?? '')),
      facts: strings(x.facts),
      concepts: strings(x.concepts),
      files_read: strings(x.files_read),
      files_modified: strings(x.files_modified),
    });
  }
  const s = (r.summary && typeof r.summary === 'object' ? r.summary : {}) as Record<string, unknown>;
  const field = (k: string) => redactString(typeof s[k] === 'string' ? (s[k] as string) : '');
  return {
    observations,
    summary: { request: field('request'), investigated: field('investigated'), learned: field('learned'), completed: field('completed'), next_steps: field('next_steps') },
  };
}

// ---- run --------------------------------------------------------------------------------------

type Failure = { at: number; message: string; kind: string; consecutive: number; next_attempt_at: number };

export function backoffMs(consecutive: number): number {
  return Math.min(30 * 60_000, 60_000 * 2 ** Math.max(0, consecutive - 1));
}

function remaining(db: Db): number {
  return (db.prepare('SELECT count(*) AS n FROM events WHERE processed_at_epoch IS NULL').get() as { n: number }).n;
}

export async function processEvents(db: Db, opts: ProcessOptions): Promise<ProcessResult> {
  const now = opts.now ?? Date.now();
  const result: ProcessResult = { status: 'done', turns: 0, observations: 0, summaries: 0, skipped: 0, remaining: 0 };

  const failure = getMeta<Failure>(db, 'processor_last_error');
  const success = getMeta<{ at: number }>(db, 'processor_last_success');
  const failing = failure && (!success || failure.at > success.at);
  if (failing && !opts.force && now < failure.next_attempt_at) {
    return { ...result, status: 'backoff', remaining: remaining(db), error: failure.message };
  }

  if (!acquireLock()) return { ...result, status: 'locked', remaining: remaining(db) };
  try {
    const turns = collectTurns(db, now, opts.idleMs ?? 30 * 60_000).slice(0, opts.maxTurns ?? 25);
    for (const turn of turns) {
      const ids = turn.events.map((e) => e.id);
      const lines = turn.events.map(renderEvent).filter((l): l is string => !!l);
      const hasContent = turn.events.some((e) => e.event === 'UserPromptSubmit' || e.event === 'PostToolUse' || e.event === 'PostToolUseFailure');
      if (!hasContent) {
        markProcessed(db, ids, now);
        result.skipped++;
        continue;
      }

      const last = turn.events[turn.events.length - 1]!;
      const promptNumber = promptNumberFor(db, turn);
      // Each failed attempt on this request halves the part size, so a request too slow to
      // summarize in one call gets smaller calls instead of the same timeout again.
      const tries = priorAttempts(db, ids[0]!);
      const base = opts.chunkChars ?? 40_000;
      const chunks = chunkTurn(lines, Math.max(Math.min(MIN_CHUNK, base), Math.floor(base / 2 ** tries)));
      const observations: Obs[] = [];
      let summary: Summary | null = null;
      try {
        for (let i = 0; i < chunks.length; i++) {
          const header = `Project: ${turn.project}\nPart ${i + 1} of ${chunks.length} of this request's log.${i > 0 ? ' Earlier parts were already recorded; do not repeat them.' : ''}\n\n`;
          const parsed = parseOutput(await opts.observer({ system: SYSTEM_PROMPT, prompt: header + chunks[i], schema: OUTPUT_SCHEMA }));
          observations.push(...parsed.observations);
          summary = parsed.summary; // the last part sees the end of the request, so its summary wins
        }
      } catch (e) {
        // A request the model keeps mishandling or timing out on must not block every later one:
        // after enough attempts it is set aside (its events stay in the table) and noted.
        // Login and other failures are not about this request, so they never set it aside.
        if (e instanceof ObserverError && (e.kind === 'bad_output' || e.kind === 'unavailable') && noteBadTurn(db, ids[0]!, now, e)) {
          markProcessed(db, ids, now);
          result.skipped++;
          continue;
        }
        recordFailure(db, e, now, failure && failing ? failure.consecutive + 1 : 1);
        return { ...result, status: 'failed', remaining: remaining(db), error: (e as Error).message };
      }

      store(db, turn, observations, summary, promptNumber, last.created_at_epoch, ids, now);
      result.turns++;
      result.observations += observations.length;
      if (summary?.request) result.summaries++;
    }
    setMeta(db, 'processor_last_success', { at: now, turns: result.turns });
    return { ...result, remaining: remaining(db) };
  } finally {
    releaseLock();
  }
}

function promptNumberFor(db: Db, turn: Turn): number | null {
  const first = turn.events.find((e) => e.event === 'UserPromptSubmit');
  const row = db
    .prepare('SELECT max(prompt_number) AS n FROM prompts WHERE session_id = ? AND created_at_epoch <= ?')
    .get(turn.sessionId, (first ?? turn.events[0]!).created_at_epoch) as { n: number | null };
  return row.n;
}

function markProcessed(db: Db, ids: number[], now: number): void {
  const stmt = db.prepare('UPDATE events SET processed_at_epoch = ? WHERE id = ?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const id of ids) stmt.run(now, id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function store(db: Db, turn: Turn, observations: Obs[], summary: Summary | null, promptNumber: number | null, at: number, ids: number[], now: number): void {
  const insObs = db.prepare(
    `INSERT INTO observations(session_id, project, type, title, subtitle, narrative, facts, concepts, files_read, files_modified, prompt_number, created_at_epoch)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insSum = db.prepare(
    `INSERT INTO summaries(session_id, project, request, investigated, learned, completed, next_steps, prompt_number, created_at_epoch)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const mark = db.prepare('UPDATE events SET processed_at_epoch = ? WHERE id = ?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const o of observations) {
      insObs.run(turn.sessionId, turn.project, o.type, o.title, o.subtitle, o.narrative, JSON.stringify(o.facts), JSON.stringify(o.concepts),
        JSON.stringify(o.files_read), JSON.stringify(o.files_modified), promptNumber, at);
    }
    if (summary?.request) {
      insSum.run(turn.sessionId, turn.project, summary.request, summary.investigated, summary.learned, summary.completed, summary.next_steps, promptNumber, at);
    }
    for (const id of ids) mark.run(now, id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const MIN_CHUNK = 10_000;
// Bad answers are the request's fault quickly; timeouts may be a slow or unreachable service, so
// they get more attempts (by then parts are at their smallest) before the request is set aside.
const MAX_ATTEMPTS = { bad_output: 3, unavailable: 6 } as const;

function priorAttempts(db: Db, firstEventId: number): number {
  const prev = getMeta<{ first_event_id: number; attempts: number }>(db, 'processor_bad_turn');
  return prev?.first_event_id === firstEventId ? prev.attempts : 0;
}

// Counts failed attempts for the request starting at firstEventId; true once it should be set aside.
function noteBadTurn(db: Db, firstEventId: number, now: number, e: ObserverError): boolean {
  const attempts = priorAttempts(db, firstEventId) + 1;
  setMeta(db, 'processor_bad_turn', { first_event_id: firstEventId, attempts, at: now, kind: e.kind, message: redactString(e.message).slice(0, 400) });
  if (attempts < MAX_ATTEMPTS[e.kind as keyof typeof MAX_ATTEMPTS]) return false;
  const skipped = getMeta<number[]>(db, 'processor_skipped_turns') ?? [];
  setMeta(db, 'processor_skipped_turns', [...skipped.slice(-49), firstEventId]);
  return true;
}

function recordFailure(db: Db, e: unknown, now: number, consecutive: number): void {
  const kind = e instanceof ObserverError ? e.kind : 'failed';
  const message = redactString(e instanceof Error ? e.message : String(e)).slice(0, 400);
  setMeta(db, 'processor_last_error', { at: now, message, kind, consecutive, next_attempt_at: now + backoffMs(consecutive) } satisfies Failure);
}
