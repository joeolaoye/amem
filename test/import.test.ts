import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../src/db.ts';
import { importClaudeMem } from '../src/import-claude-mem.ts';

let dir: string;
let src: string;
let db: Db;

// Minimal copy of the claude-mem columns the importer reads.
function makeClaudeMemDb(path: string): void {
  const c = new DatabaseSync(path);
  c.exec(`
    CREATE TABLE sdk_sessions (id INTEGER PRIMARY KEY, content_session_id TEXT, memory_session_id TEXT, project TEXT);
    CREATE TABLE observations (id INTEGER PRIMARY KEY, memory_session_id TEXT, project TEXT, text TEXT, type TEXT,
      title TEXT, subtitle TEXT, facts TEXT, narrative TEXT, concepts TEXT, files_read TEXT, files_modified TEXT,
      prompt_number INTEGER, created_at_epoch INTEGER, merged_into_project TEXT);
    CREATE TABLE session_summaries (id INTEGER PRIMARY KEY, memory_session_id TEXT, project TEXT, request TEXT,
      investigated TEXT, learned TEXT, completed TEXT, next_steps TEXT, notes TEXT, prompt_number INTEGER,
      created_at_epoch INTEGER, merged_into_project TEXT);
    CREATE TABLE user_prompts (id INTEGER PRIMARY KEY, session_db_id INTEGER, content_session_id TEXT,
      prompt_number INTEGER, prompt_text TEXT, created_at_epoch INTEGER);
    CREATE TABLE work_state_entries (id INTEGER PRIMARY KEY, project TEXT, list_name TEXT, fields TEXT, created_at_epoch INTEGER);

    INSERT INTO sdk_sessions VALUES (1, 'content-1', 'mem-1', 'proj');
    INSERT INTO observations VALUES (27567, 'mem-1', 'proj', NULL, 'discovery', 'Payout spec covers fallthrough', NULL,
      '["fact"]', 'narrative here', '["gotcha"]', '["a.ts"]', NULL, 3, 1000, NULL);
    INSERT INTO observations VALUES (27568, 'mem-1', 'old-name', 'text only', 'bugfix', 'Merged one', NULL,
      NULL, NULL, NULL, NULL, NULL, 4, 2000, 'proj');
    INSERT INTO observations VALUES (27569, 'mem-1', 'proj', NULL, 'skip', 'skip me', NULL, NULL, NULL, NULL, NULL, NULL, 5, 3000, NULL);
    INSERT INTO session_summaries VALUES (2001, 'mem-1', 'proj', 'Ship Mexico pricing', 'inv', 'learned', 'done', 'next', NULL, 3, 1500, NULL);
    INSERT INTO user_prompts VALUES (9, 1, 'content-1', 1, 'please plan this', 900);
    INSERT INTO work_state_entries VALUES (4412, 'proj', 'rio', '{"task":"Arm","status":"todo"}', 800);
  `);
  c.close();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'amem-import-'));
  src = join(dir, 'claude-mem.db');
  makeClaudeMemDb(src);
  db = openDb(join(dir, 'amem.db'));
});

test('imports everything except skip rows, keeping ids', () => {
  const { inserted, source } = importClaudeMem(db, src);
  assert.deepEqual(inserted, { observations: 2, summaries: 1, prompts: 1, work_state_entries: 1 });
  assert.deepEqual(source, inserted);

  const o = db.prepare('SELECT * FROM observations WHERE id = 27567').get() as Record<string, unknown>;
  assert.equal(o.session_id, 'content-1');
  assert.equal(o.title, 'Payout spec covers fallthrough');
  assert.equal(o.source, 'claude-mem');
  const merged = db.prepare('SELECT project, narrative FROM observations WHERE id = 27568').get() as Record<string, unknown>;
  assert.deepEqual({ ...merged }, { project: 'proj', narrative: 'text only' });
  assert.ok(db.prepare('SELECT 1 FROM summaries WHERE id = 2001').get());
  assert.ok(db.prepare('SELECT 1 FROM work_state_entries WHERE id = 4412').get());
  assert.equal((db.prepare("SELECT project FROM prompts").get() as { project: string }).project, 'proj');
});

test('imported rows are full-text searchable', () => {
  importClaudeMem(db, src);
  const hits = db
    .prepare('SELECT rowid FROM observations_fts WHERE observations_fts MATCH ? ORDER BY bm25(observations_fts)')
    .all('fallthrough');
  assert.deepEqual(hits.map((h) => h.rowid), [27567]);
  const sum = db.prepare('SELECT rowid FROM summaries_fts WHERE summaries_fts MATCH ?').all('mexico');
  assert.deepEqual(sum.map((h) => h.rowid), [2001]);
});

test('running it twice inserts nothing new', () => {
  importClaudeMem(db, src);
  const { inserted } = importClaudeMem(db, src);
  assert.deepEqual(inserted, { observations: 0, summaries: 0, prompts: 0, work_state_entries: 0 });
});

test('new rows get ids above the imported ones', () => {
  importClaudeMem(db, src);
  const r = db
    .prepare("INSERT INTO observations(project, type, title, created_at_epoch) VALUES ('proj','change','new',1)")
    .run();
  assert.ok(Number(r.lastInsertRowid) > 27569);
});

test('refuses to import over amem-created memory rows, but allows captured prompts', () => {
  db.prepare("INSERT INTO prompts(session_id, project, prompt_number, text, created_at_epoch) VALUES ('x','p',1,'hi',1)").run();
  assert.doesNotThrow(() => importClaudeMem(db, src));

  const fresh = openDb(join(dir, 'fresh.db'));
  fresh.prepare("INSERT INTO observations(project, type, title, created_at_epoch) VALUES ('p','change','t',1)").run();
  assert.throws(() => importClaudeMem(fresh, src), /amem-created rows/);
});

test('strips secrets claude-mem stored verbatim', () => {
  const key = `AKIA${'Q'.repeat(16)}`;
  const c = new DatabaseSync(src);
  c.prepare(
    "INSERT INTO observations VALUES (27570, 'mem-1', 'proj', NULL, 'discovery', ?, NULL, ?, ?, NULL, NULL, NULL, 6, 4000, NULL)",
  ).run(`Key ${key} found`, JSON.stringify([`url postgres://u:pw123456@h/db`]), 'STRIPE_SECRET_KEY=abcdef123456');
  c.prepare("INSERT INTO user_prompts VALUES (10, 1, 'content-1', 2, ?, 901)").run(`use ${key}`);
  c.prepare("INSERT INTO work_state_entries VALUES (4413, 'proj', 'x', ?, 801)").run(JSON.stringify({ k: key }));
  c.close();

  importClaudeMem(db, src);
  const o = db.prepare('SELECT title, facts, narrative FROM observations WHERE id = 27570').get() as { title: string; facts: string; narrative: string };
  assert.equal(o.title, 'Key [REDACTED] found');
  assert.ok(!o.facts.includes('pw123456'));
  assert.equal(o.narrative, 'STRIPE_SECRET_KEY=[REDACTED]');
  const all = JSON.stringify([
    db.prepare('SELECT text FROM prompts').all(),
    db.prepare('SELECT fields FROM work_state_entries').all(),
  ]);
  assert.ok(!all.includes(key));
  assert.deepEqual(JSON.parse((db.prepare('SELECT fields FROM work_state_entries WHERE id = 4413').get() as { fields: string }).fields), { k: '[REDACTED]' });
});

test('fails clearly when the source is missing', () => {
  assert.throws(() => importClaudeMem(db, join(dir, 'nope.db')), /not found/);
});

test('does not modify the claude-mem database', () => {
  importClaudeMem(db, src);
  const c = new DatabaseSync(src, { readOnly: true });
  assert.equal((c.prepare('SELECT count(*) n FROM observations').get() as { n: number }).n, 3);
  c.close();
});
