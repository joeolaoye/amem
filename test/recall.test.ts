import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../src/db.ts';
import { ftsQuery, getObservations, parseRef, RecallError, saveMemory, search, timeline, workStateRead, workStateWrite } from '../src/recall.ts';
import { handle } from '../src/mcp.ts';

const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);
const MIN = 60_000;
let home: string;
let db: Db;

function obs(id: number, project: string, type: string, title: string, at: number, facts: string[] = []): void {
  db.prepare(
    `INSERT INTO observations(id, session_id, project, type, title, subtitle, narrative, facts, concepts, files_read, files_modified, created_at_epoch)
     VALUES (?, 'sess-1234567890', ?, ?, ?, 'sub', 'narr', ?, '["gotcha"]', '["/r/a.ts"]', '["/r/b.ts"]', ?)`,
  ).run(id, project, type, title, JSON.stringify(facts), at);
}
function sum(id: number, project: string, request: string, at: number): void {
  db.prepare('INSERT INTO summaries(id, project, request, learned, next_steps, created_at_epoch) VALUES (?, ?, ?, ?, ?, ?)').run(
    id, project, request, 'learned thing', 'ship it', at,
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'amem-recall-'));
  process.env.AMEM_HOME = home;
  db = openDb(join(home, 'amem.db'));
  obs(1, 'api', 'bugfix', 'Bridge canceled transfers were refunded twice', T0, ['workflow.ts:269 missing canceled']);
  obs(2, 'api', 'discovery', 'Bridge webhook retries every five minutes', T0 + MIN);
  obs(3, 'web', 'feature', 'Refund case reference shown on transaction detail', T0 + 2 * MIN);
  obs(4, 'api', 'skip', 'Bridge internal skip row', T0 + 3 * MIN);
  obs(5, 'api', 'decision', 'Timed-out payouts are held for reconciliation', T0 + 4 * MIN);
  sum(10, 'api', 'Investigate Bridge refund handling', T0 + 4 * MIN);
});

test('ftsQuery quotes words so punctuation and FTS keywords are inert', () => {
  assert.equal(ftsQuery('bridge AND "refund" (x)', true), '"bridge" "AND" "refund" "x"');
  assert.equal(ftsQuery('a b', false), '"a" OR "b"');
  assert.equal(ftsQuery('*** --', true), null);
});

test('search ranks all-word matches, covers summaries, hides skip rows', () => {
  const out = search(db, { query: 'bridge refunded' });
  assert.match(out, /all words/);
  assert.match(out, /^1 2026-12-01 09:00 ● Bridge canceled transfers were refunded twice \[api\]$/m);
  assert.doesNotMatch(out, /skip row/);
  const any = search(db, { query: 'bridge zebra' });
  assert.match(any, /any word/);
  assert.match(any, /S10 .*Investigate Bridge refund handling \[api\]/);
});

test('search filters by project, type and date, and lists recent with no query', () => {
  assert.doesNotMatch(search(db, { query: 'refund', project: 'web' }), /\[api\]/);
  const typed = search(db, { query: 'bridge', type: 'discovery' });
  assert.match(typed, /^2 /m);
  assert.doesNotMatch(typed, /^1 |S10/m);
  assert.doesNotMatch(search(db, { query: 'bridge', since: '2026-12-01T09:00:30Z' }), /^1 /m);
  const recent = search(db, { limit: 2 }).split('\n');
  assert.match(recent[2]!, /^5 /);
  assert.match(search(db, { query: 'nonexistentword' }), /No memory found/);
  assert.throws(() => search(db, { query: '!!' }), RecallError);
  assert.throws(() => search(db, { query: 'x', since: 'yesterday-ish' }), RecallError);
});

test('get_observations returns full records for observation and summary ids', () => {
  const out = getObservations(db, [1, 'S10', '#99']);
  assert.match(out, /#1 ● bugfix · api · 2026-12-01 09:00 UTC · session sess-123/);
  assert.match(out, /- workflow.ts:269 missing canceled/);
  assert.match(out, /Files modified: \/r\/b.ts/);
  assert.match(out, /S10 request summary · api/);
  assert.match(out, /Next steps: ship it/);
  assert.match(out, /99: not found/);
  assert.throws(() => getObservations(db, []), RecallError);
  assert.throws(() => parseRef('abc'), RecallError);
});

test('timeline shows same-project neighbours in order and marks the anchor', () => {
  const out = timeline(db, { anchor: 2, before: 1, after: 2 });
  const lines = out.split('\n');
  assert.match(lines[0]!, /Timeline for api around 2/);
  assert.match(lines[1]!, /^ {2}1 /);
  assert.match(lines[2]!, /^→ 2 /);
  assert.match(out, /5 .*Timed-out/);
  assert.match(out, /S10/);
  assert.doesNotMatch(out, /\[web\]|skip row/);
  assert.match(timeline(db, { query: 'webhook retries' }), /→ 2 /);
  assert.match(timeline(db, { anchor: 'S10', before: 1, after: 0 }), /→ S10/);
});

test('save_memory stores a searchable, redacted note', () => {
  const out = saveMemory(db, { text: 'Deploys need the VPN; token ghp_abcdefghijklmnopqrstuvwxyz0123456789 is old', title: 'Deploys need VPN', project: 'api', now: T0 });
  const id = Number(/observation (\d+)/.exec(out)![1]);
  const row = db.prepare('SELECT narrative, source, type FROM observations WHERE id = ?').get(id) as Record<string, string>;
  assert.doesNotMatch(row.narrative!, /ghp_/);
  assert.equal(row.source, 'manual');
  assert.match(search(db, { query: 'deploys vpn' }), new RegExp(`^${id} `, 'm'));
  assert.throws(() => saveMemory(db, { text: '  ', project: 'api' }), RecallError);
  assert.throws(() => saveMemory(db, { text: 'x', type: 'bogus', project: 'api' }), RecallError);
});

test('work_state write folds items and state, read hides closed unless asked', () => {
  workStateWrite(db, { project: 'api', list: 'BKE-1', fields: { task: 'fix', status: 'doing' } });
  workStateWrite(db, { project: 'api', list: 'BKE-1', fields: '{"task":"test","status":"done"}' });
  const w = workStateWrite(db, { project: 'api', list: 'BKE-1', fields: { pr: 4266, secret: 'hunter2' } });
  assert.match(w, /\[doing\] fix/);
  assert.match(w, /1 closed item hidden/);
  assert.doesNotMatch(w, /hunter2/);
  assert.match(workStateRead(db, { project: 'api', includeClosed: true }), /\[done\] test/);
  workStateWrite(db, { project: 'api', list: 'BKE-1', fields: { status: 'done' } });
  assert.match(workStateRead(db, { project: 'api' }), /No open work-state lists/);
  assert.match(workStateRead(db, { project: 'api', list: 'BKE-1' }), /BKE-1 \(closed\)/);
  assert.throws(() => workStateWrite(db, { project: 'api', list: 'x', fields: {} }), RecallError);
  assert.throws(() => workStateWrite(db, { project: 'api', list: 'x', fields: 'not json' }), RecallError);
  assert.throws(() => workStateWrite(db, { project: 'api', list: '', fields: { a: 1 } }), RecallError);
});

test('MCP handler answers initialize, lists tools, and reports tool errors without crashing', () => {
  const init = handle(db, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, 'api')!;
  assert.equal((init.result as { protocolVersion: string }).protocolVersion, '2025-06-18');
  assert.equal(handle(db, { jsonrpc: '2.0', method: 'notifications/initialized' }, 'api'), null);
  const tools = (handle(db, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'api')!.result as { tools: { name: string }[] }).tools;
  assert.deepEqual(tools.map((t) => t.name), [
    'list_projects', 'project_brief', 'project_history', 'search', 'timeline', 'get_observations', 'save_memory', 'work_state_read', 'work_state_write',
  ]);
  const bad = handle(db, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_observations', arguments: { ids: [] } } }, 'api')!;
  assert.equal((bad.result as { isError: boolean }).isError, true);
  const ok = handle(db, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'work_state_write', arguments: { list: 'L', fields: { k: 1 } } } }, 'api')!;
  assert.match(JSON.stringify(ok.result), /Recorded in api\/L/);
  assert.equal((handle(db, { jsonrpc: '2.0', id: 5, method: 'nope' }, 'api')!.error as { code: number }).code, -32601);
});

test('the mcp command speaks JSON-RPC over stdio', async () => {
  db.close();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'src', 'cli.ts'), 'mcp'], {
    env: { ...process.env, AMEM_HOME: home },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  const msgs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    'not json',
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search', arguments: { query: 'webhook' } } },
  ];
  child.stdin.end(msgs.map((m) => (typeof m === 'string' ? m : JSON.stringify(m))).join('\n') + '\n');
  await new Promise((r) => child.on('close', r));
  const replies = out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(replies.length, 3);
  assert.equal((replies[0]!.result as { serverInfo: { name: string } }).serverInfo.name, 'amem');
  assert.equal((replies[1]!.error as { code: number }).code, -32700);
  assert.match(JSON.stringify(replies[2]!.result), /Bridge webhook retries/);
  db = openDb(join(home, 'amem.db'));
});
