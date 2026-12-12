import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Db = DatabaseSync;

export function amemHome(): string {
  return process.env.AMEM_HOME ?? join(homedir(), '.amem');
}

export function dbPath(): string {
  return join(amemHome(), 'amem.db');
}

// Each entry moves the schema up one version. Never edit a shipped entry: add a new one.
const MIGRATIONS: string[] = [
  `
  -- Raw hook events. Written by capture, read by the processor (Phase 1).
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    event TEXT NOT NULL,
    project TEXT NOT NULL,
    cwd TEXT,
    tool_name TEXT,
    agent_id TEXT,
    payload TEXT NOT NULL,
    created_at_epoch INTEGER NOT NULL,
    processed_at_epoch INTEGER
  );
  CREATE INDEX idx_events_unprocessed ON events(processed_at_epoch, id);
  CREATE INDEX idx_events_session ON events(session_id, id);

  -- One row per Claude Code session: what it is doing right now.
  CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    cwd TEXT,
    branch TEXT,
    started_at_epoch INTEGER NOT NULL,
    last_seen_epoch INTEGER NOT NULL,
    last_event TEXT,
    last_tool TEXT,
    last_prompt TEXT,
    prompt_count INTEGER NOT NULL DEFAULT 0,
    ended_at_epoch INTEGER
  );
  CREATE INDEX idx_sessions_project_live ON sessions(project, ended_at_epoch, last_seen_epoch);

  CREATE TABLE prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    project TEXT NOT NULL,
    prompt_number INTEGER NOT NULL,
    text TEXT NOT NULL,
    created_at_epoch INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'amem'
  );
  CREATE INDEX idx_prompts_session ON prompts(session_id, prompt_number);

  -- Compressed memory. Imported ids keep their claude-mem numbers.
  CREATE TABLE observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT,
    project TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT,
    subtitle TEXT,
    narrative TEXT,
    facts TEXT,
    concepts TEXT,
    files_read TEXT,
    files_modified TEXT,
    prompt_number INTEGER,
    created_at_epoch INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'amem'
  );
  CREATE INDEX idx_observations_project_time ON observations(project, created_at_epoch);

  CREATE TABLE summaries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT,
    project TEXT NOT NULL,
    request TEXT,
    investigated TEXT,
    learned TEXT,
    completed TEXT,
    next_steps TEXT,
    notes TEXT,
    prompt_number INTEGER,
    created_at_epoch INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'amem'
  );
  CREATE INDEX idx_summaries_project_time ON summaries(project, created_at_epoch);

  -- Append-only. Current state is the fold of entries in id order (see workstate.ts).
  CREATE TABLE work_state_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL,
    list_name TEXT NOT NULL,
    fields TEXT NOT NULL,
    created_at_epoch INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'amem'
  );
  CREATE INDEX idx_work_state_project_list ON work_state_entries(project, list_name, id);

  CREATE VIRTUAL TABLE observations_fts USING fts5(
    title, subtitle, narrative, facts, concepts, files,
    content='', contentless_delete=1, tokenize='porter unicode61'
  );
  CREATE VIRTUAL TABLE summaries_fts USING fts5(
    request, investigated, learned, completed, next_steps, notes,
    content='', contentless_delete=1, tokenize='porter unicode61'
  );

  CREATE TRIGGER observations_ai AFTER INSERT ON observations BEGIN
    INSERT INTO observations_fts(rowid, title, subtitle, narrative, facts, concepts, files)
    VALUES (new.id, new.title, new.subtitle, new.narrative, new.facts, new.concepts,
            coalesce(new.files_read, '') || ' ' || coalesce(new.files_modified, ''));
  END;
  CREATE TRIGGER observations_ad AFTER DELETE ON observations BEGIN
    DELETE FROM observations_fts WHERE rowid = old.id;
  END;
  CREATE TRIGGER summaries_ai AFTER INSERT ON summaries BEGIN
    INSERT INTO summaries_fts(rowid, request, investigated, learned, completed, next_steps, notes)
    VALUES (new.id, new.request, new.investigated, new.learned, new.completed, new.next_steps, new.notes);
  END;
  CREATE TRIGGER summaries_ad AFTER DELETE ON summaries BEGIN
    DELETE FROM summaries_fts WHERE rowid = old.id;
  END;

  -- Key/value health and bookkeeping (import receipts, last hook error, ...).
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at_epoch INTEGER NOT NULL
  );
  `,
  `
  -- Viewer (newest-first feed across tables) and per-session counts.
  CREATE INDEX idx_observations_time ON observations(created_at_epoch);
  CREATE INDEX idx_observations_session ON observations(session_id);
  CREATE INDEX idx_summaries_time ON summaries(created_at_epoch);
  CREATE INDEX idx_summaries_session ON summaries(session_id);
  CREATE INDEX idx_prompts_time ON prompts(created_at_epoch);
  `,
  `
  -- Each project's memory compressed into one rolling brief (src/brief.ts). Rows are versions:
  -- the newest row of a project is its current brief. through_* are high-water marks: records
  -- with a lower id are folded in, records above them are waiting for the next brief.
  CREATE TABLE briefs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL,
    brief TEXT NOT NULL,
    through_obs_id INTEGER NOT NULL,
    through_sum_id INTEGER NOT NULL,
    since_epoch INTEGER NOT NULL,
    folded INTEGER NOT NULL,
    created_at_epoch INTEGER NOT NULL
  );
  CREATE INDEX idx_briefs_project ON briefs(project, id);
  `,
  `
  -- Project views group observations by project and type and count prompts per project; on a
  -- database with years of imported memory those are the most expensive scans in the viewer.
  CREATE INDEX idx_observations_project_type ON observations(project, type, created_at_epoch);
  CREATE INDEX idx_prompts_project ON prompts(project);
  `,
];

export function openDb(path: string = dbPath()): Db {
  const dir = path === ':memory:' ? null : join(path, '..');
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fresh = path !== ':memory:' && !existsSync(path);
  const db = new DatabaseSync(path);
  if (fresh) chmodSync(path, 0o600);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Re-check inside the write lock: another process may have migrated meanwhile.
      const now = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      if (now > v) {
        db.exec('COMMIT');
        continue;
      }
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

export function setMeta(db: Db, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO meta(key, value, updated_at_epoch) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_epoch = excluded.updated_at_epoch`,
  ).run(key, JSON.stringify(value), Date.now());
}

export function getMeta<T>(db: Db, key: string): T | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : undefined;
}
