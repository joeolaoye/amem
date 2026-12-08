import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, type Db } from '../src/db.ts';
import { compare, renderCompare, syncWorkState } from '../src/compare.ts';
import { workStateRead, workStateWrite } from '../src/recall.ts';

const T0 = Date.UTC(2026, 11, 8, 15, 0, 0);
const MIN = 60_000;
let home: string;
let cmPath: string;
let db: Db;
let cm: DatabaseSync;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'amem-cmp-'));
  process.env.AMEM_HOME = home;
  cmPath = join(home, 'claude-mem.db');
  cm = new DatabaseSync(cmPath);
  cm.exec(`
    CREATE TABLE sdk_sessions (id INTEGER PRIMARY KEY, content_session_id TEXT, memory_session_id TEXT, project TEXT);
    CREATE TABLE observations (id INTEGER PRIMARY KEY, memory_session_id TEXT, project TEXT, type TEXT, title TEXT, created_at_epoch INTEGER);
    CREATE TABLE session_summaries (id INTEGER PRIMARY KEY, memory_session_id TEXT, project TEXT, request TEXT, created_at_epoch INTEGER);
    CREATE TABLE work_state_entries (id INTEGER PRIMARY KEY, project TEXT, list_name TEXT, fields TEXT, created_at_epoch INTEGER);
    INSERT INTO sdk_sessions VALUES (1, 'sess-both', 'm1', 'api'), (2, 'sess-cm-only', 'm2', 'api'), (3, 'sess-uncaptured', 'm3', 'api');
  `);
  const o = cm.prepare('INSERT INTO observations(memory_session_id, project, type, title, created_at_epoch) VALUES (?, ?, ?, ?, ?)');
  o.run('m1', 'api', 'bugfix', 'cm saw the bug', T0 + MIN);
  o.run('m2', 'api', 'discovery', 'cm only', T0 + 2 * MIN);
  o.run('m3', 'api', 'discovery', 'before amem hooks', T0 + 3 * MIN);
  o.run('m1', 'api', 'skip', 'skip row', T0 + 4 * MIN);
  o.run('m1', 'api', 'discovery', 'too old', T0 - 60 * MIN);
  cm.prepare('INSERT INTO session_summaries(memory_session_id, project, request, created_at_epoch) VALUES (?, ?, ?, ?)').run('m1', 'api', 'r', T0 + 5 * MIN);

  db = openDb(join(home, 'amem.db'));
  const ev = db.prepare("INSERT INTO events(session_id, event, project, payload, created_at_epoch, processed_at_epoch) VALUES (?, 'Stop', 'api', '{}', ?, ?)");
  ev.run('sess-both', T0, T0);
  ev.run('sess-cm-only', T0, T0);
  const s = db.prepare("INSERT INTO sessions(session_id, project, started_at_epoch, last_seen_epoch) VALUES (?, 'api', ?, ?)");
  for (const id of ['sess-both', 'sess-cm-only', 'sess-amem-only']) s.run(id, T0, T0);
  const ao = db.prepare("INSERT INTO observations(session_id, project, type, title, created_at_epoch) VALUES (?, 'api', 'bugfix', ?, ?)");
  ao.run('sess-both', 'amem saw the bug', T0 + MIN);
  ao.run('sess-amem-only', 'amem only', T0 + 2 * MIN);
});

test('compare counts both systems over the window and finds coverage gaps', () => {
  const r = compare(db, cmPath, { samples: 5, now: T0 + 10 * MIN });
  assert.equal(r.since, T0);
  const total = r.days.reduce((a, d) => ({ cm: a.cm + d.claudeMem.obs, cms: a.cms + d.claudeMem.sums, am: a.am + d.amem.obs }), { cm: 0, cms: 0, am: 0 });
  assert.deepEqual(total, { cm: 3, cms: 1, am: 2 });
  assert.equal(r.sessions.both, 1);
  assert.deepEqual(r.sessions.onlyClaudeMem, ['sess-cm-only']);
  assert.deepEqual(r.sessions.onlyAmem, ['sess-amem-only']);
  assert.deepEqual(r.sessions.inProgress, []);
  assert.deepEqual(compare(db, cmPath).samples, []);
  db.prepare("INSERT INTO events(session_id, event, project, payload, created_at_epoch) VALUES ('sess-cm-only', 'PostToolUse', 'api', '{}', ?)").run(T0 + 6 * MIN);
  const later = compare(db, cmPath, { now: T0 + 10 * MIN });
  assert.deepEqual(later.sessions.inProgress, ['sess-cm-only']);
  assert.deepEqual(later.sessions.onlyClaudeMem, []);
  assert.deepEqual(r.samples[0], { session: 'sess-both', project: 'api', claudeMem: ['cm saw the bug'], amem: ['amem saw the bug'] });
  const text = renderCompare(r);
  assert.match(text, /captured by amem but memory only in claude-mem: 1 \(sess-cm-\)/);
  assert.match(text, /processor last success: never/);
});

test('sync-work-state copies new claude-mem entries once, and folding follows time not id', () => {
  cm.prepare('INSERT INTO work_state_entries(project, list_name, fields, created_at_epoch) VALUES (?, ?, ?, ?)').run(
    'api', 'BKE-1', JSON.stringify({ task: 'ship', status: 'todo', token: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }), T0 + MIN,
  );
  // amem's own later write must win over the older claude-mem entry copied after it.
  workStateWrite(db, { project: 'api', list: 'BKE-1', fields: { task: 'ship', status: 'doing' }, now: T0 + 5 * MIN });
  assert.equal(compare(db, cmPath).workStatePending, 1);
  assert.equal(syncWorkState(db, cmPath), 1);
  assert.equal(syncWorkState(db, cmPath), 0);
  const out = workStateRead(db, { project: 'api' });
  assert.match(out, /\[doing\] ship/);
  assert.doesNotMatch(out, /ghp_/);
  assert.equal(compare(db, cmPath).workStatePending, 0);
});

test('compare reports a missing claude-mem database clearly', () => {
  assert.throws(() => compare(db, join(home, 'nope.db')), /claude-mem database not found/);
});
