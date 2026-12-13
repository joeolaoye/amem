import { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { amemHome, setMeta, type Db } from './db.ts';
import { isSecretFile, redactValue, REDACTED } from './redact.ts';
import { repoInfo } from './project.ts';

export type HookInput = {
  session_id?: string;
  hook_event_name?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  prompt?: string;
  source?: string;
  agent_id?: string;
  responseText?: string; // ZCode: the assistant's final message (aliased to last_assistant_message too)
  [key: string]: unknown;
};

export type CapturedEvent = {
  session_id: string;
  event: string;
  project: string;
  branch: string | null;
  cwd: string | null;
  tool_name: string | null;
  agent_id: string | null;
  payload: Record<string, unknown>;
  created_at_epoch: number;
};

const MAX_STRING = 8_000;
const KEEP_HEAD = 6_000;

// Shell commands whose output is credentials by design.
const SECRET_COMMAND =
  /\b(?:printenv|doppler\s+secrets|security\s+find-(?:generic|internet)-password|aws\s+configure\s+(?:get|export-credentials)|gh\s+auth\s+token|aws\s+sts\s+get-session-token|op\s+(?:read|item\s+get))\b|(?:^|[;&|]\s*)env\s*(?:$|[;&|])/;

// ZCode builds hook input by spreading its own camelCase event object and adding the Claude Code
// snake_case fields beside it, so `toolInput`/`toolResponse` arrive as full duplicates of
// `tool_input`/`tool_response`. Dropping content from one spelling would leave the other in the
// payload, so the duplicates are folded into the snake_case fields before anything is inspected.
// Fields amem reads are kept under their documented names; ZCode's extra context is retained.
const ALIASES: Record<string, string> = {
  toolInput: 'tool_input',
  toolResponse: 'tool_response',
  toolName: 'tool_name',
  responseText: 'last_assistant_message',
  responsePreview: 'last_assistant_message',
};

function normalizeHookInput(input: HookInput): HookInput {
  const out: HookInput = { ...input };
  for (const [from, to] of Object.entries(ALIASES)) {
    if (!(from in out)) continue;
    const value = out[from];
    delete out[from];
    if (out[to] === undefined) out[to] = value;
  }
  return out;
}

function truncate(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.length <= MAX_STRING) return value;
    const tail = MAX_STRING - KEEP_HEAD;
    return `${value.slice(0, KEEP_HEAD)}\n…[${value.length - MAX_STRING} chars cut]…\n${value.slice(-tail)}`;
  }
  if (Array.isArray(value)) return value.map(truncate);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, truncate(v)]));
  }
  return value;
}

// Drops content that is a secret by where it came from, before pattern redaction runs.
function dropSecretSources(input: HookInput): HookInput {
  const out: HookInput = { ...input };
  const ti = input.tool_input ?? {};
  const filePath = typeof ti.file_path === 'string' ? ti.file_path : typeof ti.path === 'string' ? ti.path : undefined;
  const command = typeof ti.command === 'string' ? ti.command : undefined;
  const commandTouchesSecretFile = command?.split(/[\s'"<>|;&]+/).some(isSecretFile) ?? false;

  if (isSecretFile(filePath) || commandTouchesSecretFile || (command && SECRET_COMMAND.test(command))) {
    if ('tool_response' in out) out.tool_response = REDACTED;
    const safeInput: Record<string, unknown> = { ...ti };
    for (const k of ['content', 'new_string', 'old_string', 'edits']) if (k in safeInput) safeInput[k] = REDACTED;
    out.tool_input = safeInput;
  }
  return out;
}

export function toEvent(input: HookInput, eventName: string, now = Date.now()): CapturedEvent {
  const normalized = normalizeHookInput(input);
  const cwd = typeof normalized.cwd === 'string' ? normalized.cwd : null;
  const { project, branch } = cwd ? repoInfo(cwd) : { project: 'unknown', branch: null };
  const { transcript_path: _t, transcriptPath: _tp, ...rest } = dropSecretSources(normalized);
  const payload = truncate(redactValue(rest)) as Record<string, unknown>;
  return {
    session_id: normalized.session_id ?? 'unknown',
    event: normalized.hook_event_name ?? eventName,
    project,
    branch,
    cwd,
    tool_name: normalized.tool_name ?? null,
    agent_id: typeof normalized.agent_id === 'string' ? normalized.agent_id : null,
    payload,
    created_at_epoch: now,
  };
}

export function writeEvent(db: Db, e: CapturedEvent): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO events(session_id, event, project, cwd, tool_name, agent_id, payload, created_at_epoch)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(e.session_id, e.event, e.project, e.cwd, e.tool_name, e.agent_id, JSON.stringify(e.payload), e.created_at_epoch);

    const prompt = e.event === 'UserPromptSubmit' && typeof e.payload.prompt === 'string' ? e.payload.prompt : null;
    db.prepare(
      `INSERT INTO sessions(session_id, project, cwd, branch, started_at_epoch, last_seen_epoch, last_event, last_tool, last_prompt, prompt_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         project = excluded.project,
         cwd = coalesce(excluded.cwd, sessions.cwd),
         branch = coalesce(excluded.branch, sessions.branch),
         last_seen_epoch = excluded.last_seen_epoch,
         last_event = excluded.last_event,
         last_tool = coalesce(excluded.last_tool, sessions.last_tool),
         last_prompt = coalesce(excluded.last_prompt, sessions.last_prompt),
         prompt_count = sessions.prompt_count + excluded.prompt_count,
         ended_at_epoch = CASE WHEN excluded.last_event = 'SessionEnd' THEN excluded.last_seen_epoch
                               WHEN excluded.last_event = 'SessionStart' THEN NULL
                               ELSE sessions.ended_at_epoch END`,
    ).run(
      e.session_id,
      e.project,
      e.cwd,
      e.branch,
      e.created_at_epoch,
      e.created_at_epoch,
      e.event,
      e.tool_name,
      prompt ? prompt.slice(0, 200) : null,
      prompt ? 1 : 0,
    );
    if (prompt) {
      const { n } = db.prepare('SELECT prompt_count AS n FROM sessions WHERE session_id = ?').get(e.session_id) as { n: number };
      db.prepare(
        'INSERT INTO prompts(session_id, project, prompt_number, text, created_at_epoch) VALUES (?, ?, ?, ?, ?)',
      ).run(e.session_id, e.project, n, prompt, e.created_at_epoch);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Fallback when the database cannot be written: events wait in a JSONL spool and are
// replayed by the next hook that can write. Nothing is dropped because of a lock or a bad file.
export function spoolPath(): string {
  return join(amemHome(), 'spool.jsonl');
}

export function spoolEvent(e: CapturedEvent): void {
  appendFileSync(spoolPath(), `${JSON.stringify(e)}\n`, { mode: 0o600 });
}

export function drainSpool(db: Db): number {
  const path = spoolPath();
  if (!existsSync(path)) return 0;
  const claimed = `${path}.${process.pid}`;
  try {
    renameSync(path, claimed); // atomic claim: concurrent hooks cannot replay the same lines twice
  } catch {
    return 0; // another hook claimed it first
  }
  let replayed = 0;
  const failed: string[] = [];
  for (const line of readFileSync(claimed, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let event: CapturedEvent;
    try {
      event = JSON.parse(line) as CapturedEvent;
    } catch {
      // A torn line (crash mid-append) can never be replayed; park it for inspection.
      appendFileSync(`${path}.bad`, `${line}\n`, { mode: 0o600 });
      continue;
    }
    try {
      writeEvent(db, event);
      replayed++;
    } catch {
      failed.push(line); // still locked or similar: keep it for the next hook
    }
  }
  unlinkSync(claimed);
  for (const line of failed) appendFileSync(path, `${line}\n`, { mode: 0o600 });
  if (replayed) setMeta(db, 'last_spool_replay', { replayed, failed: failed.length, at: Date.now() });
  return replayed;
}
