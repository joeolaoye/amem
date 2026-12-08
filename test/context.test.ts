import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setMeta, type Db } from '../src/db.ts';
import { buildContext } from '../src/context.ts';
import { foldEntries, isOpenList } from '../src/workstate.ts';

let db: Db;
const NOW = Date.UTC(2026, 11, 8, 15, 0);
const ctx = (extra: Record<string, unknown> = {}) =>
  buildContext(db, { project: 'p', sessionId: 'me', now: NOW, timeZone: 'UTC', ...extra });

beforeEach(() => {
  db = openDb(':memory:');
});

function obs(id: number, type: string, title: string, at: number, project = 'p') {
  db.prepare('INSERT INTO observations(id, project, type, title, created_at_epoch) VALUES (?, ?, ?, ?, ?)').run(
    id, project, type, title, at,
  );
}

function ws(list: string, fields: Record<string, unknown>, project = 'p') {
  db.prepare('INSERT INTO work_state_entries(project, list_name, fields, created_at_epoch) VALUES (?, ?, ?, ?)').run(
    project, list, JSON.stringify(fields), NOW,
  );
}

test('empty project says so and still renders', () => {
  const out = ctx();
  assert.match(out, /# amem memory for p/);
  assert.match(out, /no memory recorded for this project yet/);
  assert.doesNotMatch(out, /Health:/);
});

test('timeline groups by day, oldest first, mixes summaries, hides skip types and other projects', () => {
  obs(10, 'bugfix', 'Fixed A', Date.UTC(2026, 11, 7, 9, 5));
  obs(11, 'skip', 'noise', Date.UTC(2026, 11, 7, 9, 6));
  obs(12, 'decision', 'Chose B', Date.UTC(2026, 11, 8, 14, 30));
  obs(13, 'feature', 'Other project', Date.UTC(2026, 11, 8, 14, 31), 'q');
  db.prepare('INSERT INTO summaries(id, project, request, created_at_epoch) VALUES (?, ?, ?, ?)').run(
    7, 'p', 'Ship the thing', Date.UTC(2026, 11, 8, 14, 0),
  );
  const out = ctx();
  const i7 = out.indexOf('### Dec 7, 2026');
  const i8 = out.indexOf('### Dec 8, 2026');
  assert.ok(i7 >= 0 && i8 > i7);
  assert.match(out, /10 9:05a ● Fixed A/);
  assert.match(out, /S7 2:00p Ship the thing/);
  assert.ok(out.indexOf('S7 ') < out.indexOf('12 2:30p ⚖ Chose B'));
  assert.doesNotMatch(out, /noise|Other project/);
});

test('open work shows open lists and items only', () => {
  ws('feature-x', { task: 'write tests', status: 'doing' });
  ws('feature-x', { task: 'ship', status: 'todo', pr: 'https://example/pr/1' });
  ws('feature-x', { task: 'write tests', status: 'done' });
  ws('closed-list', { task: 'a', status: 'todo' });
  ws('closed-list', { status: 'done' });
  ws('agent-lifecycle', { task: 'Agent 1', status: 'running' });
  ws('notes', { branch: 'main', blocked_on: 'review' });
  const out = ctx();
  assert.match(out, /## Open work/);
  assert.match(out, /\[todo\] ship \(pr=https:\/\/example\/pr\/1\)/);
  assert.doesNotMatch(out, /write tests|closed-list|agent-lifecycle/);
  assert.match(out, /- notes: branch=main; blocked_on=review/);
});

test('fold: latest wins, null clears, malformed rows are skipped', () => {
  const lists = foldEntries([
    { list_name: 'l', fields: '{"a":1,"b":2}', created_at_epoch: 1 },
    { list_name: 'l', fields: 'not json', created_at_epoch: 2 },
    { list_name: 'l', fields: '{"a":3,"b":null}', created_at_epoch: 3 },
  ]);
  const l = lists.get('l')!;
  assert.deepEqual(l.state, { a: 3 });
  assert.equal(l.updatedAt, 3);
  assert.ok(isOpenList(l));
  assert.ok(!isOpenList({ name: 'empty', state: {}, items: new Map(), updatedAt: 0 }));
});

test('lists other live sessions in the project, not self, ended or stale ones', () => {
  const ins = db.prepare(
    `INSERT INTO sessions(session_id, project, cwd, branch, started_at_epoch, last_seen_epoch, last_prompt, ended_at_epoch)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  ins.run('me', 'p', '/r', 'main', NOW, NOW, null, null);
  ins.run('other-live-1234', 'p', '/r/wt', 'fix/z', NOW, NOW - 5 * 60_000, 'fix the bug', null);
  ins.run('ended', 'p', '/r', 'x', NOW, NOW, null, NOW);
  ins.run('stale', 'p', '/r', 'y', NOW, NOW - 3 * 3600_000, null, null);
  ins.run('elsewhere', 'q', '/q', 'z', NOW, NOW, null, null);
  const out = ctx();
  assert.match(out, /## Other sessions working in p right now/);
  assert.match(out, /other-li on fix\/z in \/r\/wt, active 5 min ago · last ask: "fix the bug"/);
  assert.doesNotMatch(out, /\bended\b|stale|elsewhere|- me /);
});

test('health line reports unprocessed events and recent hook errors', () => {
  db.prepare(
    "INSERT INTO events(session_id, event, project, payload, created_at_epoch) VALUES ('s','Stop','p','{}',?)",
  ).run(NOW - 2 * 3600_000);
  setMeta(db, 'last_hook_error', { message: 'disk full', at: NOW - 60_000 });
  const out = ctx();
  assert.match(out, /Health: 1 captured events waiting; the processor has never run/);
  assert.match(out, /Last capture error 1 min ago: disk full/);
});

test('health line stays quiet about a request still in progress, and reports a failing processor', () => {
  db.prepare(
    "INSERT INTO events(session_id, event, project, payload, created_at_epoch) VALUES ('s','UserPromptSubmit','p','{}',?)",
  ).run(NOW - 5 * 60_000);
  assert.doesNotMatch(ctx(), /Health:/);
  setMeta(db, 'processor_last_success', { at: NOW - 3600_000 });
  setMeta(db, 'processor_last_error', { at: NOW - 120_000, message: 'claude CLI exit 1: not logged in', kind: 'auth', consecutive: 2, next_attempt_at: NOW });
  assert.match(ctx(), /Health: Memory processor failing \(last attempt 2 min ago\): claude CLI exit 1: not logged in/);
  setMeta(db, 'processor_last_success', { at: NOW });
  assert.doesNotMatch(ctx(), /Health:/);
});

test('respects the character budget by trimming the oldest timeline lines', () => {
  for (let i = 1; i <= 40; i++) obs(i, 'discovery', `finding number ${i} ${'z'.repeat(80)}`, NOW - (41 - i) * 60_000);
  const out = ctx({ maxChars: 2_000 });
  assert.ok(out.length <= 2_000);
  assert.match(out, /finding number 40/);
  assert.doesNotMatch(out, /finding number 1 /);
});

test('a long request still running is not reported as a stuck backlog', () => {
  db.prepare("INSERT INTO sessions(session_id, project, started_at_epoch, last_seen_epoch) VALUES ('long', 'p', ?, ?)").run(NOW - 3 * 3600_000, NOW - 60_000);
  db.prepare("INSERT INTO events(session_id, event, project, payload, created_at_epoch) VALUES ('long','UserPromptSubmit','p','{}',?)").run(NOW - 2 * 3600_000);
  assert.doesNotMatch(ctx(), /Health:/);
  db.prepare("UPDATE sessions SET last_seen_epoch = ? WHERE session_id = 'long'").run(NOW - 50 * 60_000);
  assert.match(ctx(), /Health: 1 captured events waiting/);
});
