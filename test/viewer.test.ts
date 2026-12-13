import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openDb, type Db } from '../src/db.ts';
import { createViewer, feed } from '../src/viewer.ts';

const T0 = Date.UTC(2026, 11, 8, 10, 0, 0);
let db: Db;
let server: Server;
let port: number;

beforeEach(async () => {
  const home = mkdtempSync(join(tmpdir(), 'amem-view-'));
  process.env.AMEM_HOME = home;
  db = openDb(join(home, 'amem.db'));
  const o = db.prepare("INSERT INTO observations(id, session_id, project, type, title, facts, created_at_epoch) VALUES (?, 's1', ?, ?, ?, '[\"a fact\"]', ?)");
  // Three observations and a summary share one timestamp (one request), as the processor writes them.
  o.run(1, 'api', 'bugfix', 'Bridge canceled bug', T0);
  o.run(2, 'api', 'decision', 'Hold timed-out payouts', T0);
  o.run(3, 'web', 'feature', '<img src=x onerror=alert(1)>', T0);
  o.run(4, 'api', 'skip', 'hidden skip row', T0 + 1);
  o.run(5, 'api', 'discovery', 'Older finding', T0 - 60_000);
  db.prepare("INSERT INTO summaries(id, session_id, project, request, created_at_epoch) VALUES (7, 's1', 'api', 'Fix the Bridge bug', ?)").run(T0);
  db.prepare("INSERT INTO prompts(session_id, project, prompt_number, text, created_at_epoch) VALUES ('s1', 'api', 1, 'please fix 100% of it', ?)").run(T0 - 120_000);
  db.prepare("INSERT INTO sessions(session_id, project, started_at_epoch, last_seen_epoch, prompt_count) VALUES ('s1', 'api', ?, ?, 1)").run(T0, T0);
  server = createViewer(db, 0);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  // createViewer was told port 0; rebuild with the real port so the Host check matches.
  await new Promise<void>((r) => server.close(() => r()));
  server = createViewer(db, port);
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  db.close();
});

function get(path: string, opts: { host?: string; method?: string } = {}): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: { host: opts.host ?? `127.0.0.1:${port}` } }, (res) => {
      let body = '';
      res.on('data', (d: Buffer) => (body += d.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}
const json = async (path: string) => JSON.parse((await get(path)).body) as Record<string, unknown>;

test('feed lists newest first, keeps a request together, hides skip rows', () => {
  const { items } = feed(db, new URLSearchParams());
  assert.deepEqual(items.map((i) => `${i.kind}:${i.id}`), ['summary:7', 'observation:3', 'observation:2', 'observation:1', 'observation:5', 'prompt:1']);
});

test('feed pages with a cursor across tied timestamps without gaps or repeats', () => {
  const seen: string[] = [];
  let before = '';
  for (let i = 0; i < 10; i++) {
    const page = feed(db, new URLSearchParams({ limit: '2', ...(before ? { before } : {}) }));
    seen.push(...page.items.map((x) => `${x.kind}:${x.id}`));
    if (!page.next) break;
    before = page.next;
  }
  assert.deepEqual(seen, ['summary:7', 'observation:3', 'observation:2', 'observation:1', 'observation:5', 'prompt:1']);
});

test('feed "after" returns only newer rows, for live updates', () => {
  const key = `${T0}:1:2`; // observation 2
  assert.deepEqual(feed(db, new URLSearchParams({ after: key })).items.map((i) => `${i.kind}:${i.id}`), ['summary:7', 'observation:3']);
});

test('feed filters by search, project, type, date; prompt search treats % literally', () => {
  const ids = (q: Record<string, string>) => feed(db, new URLSearchParams(q)).items.map((i) => `${i.kind}:${i.id}`);
  assert.deepEqual(ids({ q: 'bridge' }), ['summary:7', 'observation:1']);
  assert.deepEqual(ids({ project: 'web' }), ['observation:3']);
  assert.deepEqual(ids({ type: 'decision' }), ['observation:2']);
  assert.deepEqual(ids({ type: 'prompt', q: '100%' }), ['prompt:1']);
  assert.deepEqual(ids({ type: 'prompt', q: '10%0' }), []);
  assert.deepEqual(ids({ from: String(T0 - 70_000), to: String(T0) }), ['observation:5']);
});

test('API serves status, item, sessions and work', async () => {
  const st = await json('/api/status');
  assert.equal((st.counts as Record<string, number>).observations, 4);
  const it = await json('/api/item?kind=observation&id=1');
  assert.deepEqual(it.facts, ['a fact']);
  assert.equal((await get('/api/item?kind=observation&id=99')).status, 404);
  const sess = JSON.parse((await get('/api/sessions')).body) as { observations: number }[];
  assert.equal(sess[0]!.observations, 4); // all four visible observations of s1; the skip row is not counted
  assert.deepEqual(JSON.parse((await get('/api/work')).body), []);
});

test('the project count includes projects known only through request summaries', async () => {
  db.prepare("INSERT INTO summaries(id, session_id, project, request, created_at_epoch) VALUES (8, 's1', 'sumonly', 'Only a request, no observations', ?)").run(T0);
  const st = await json('/api/status');
  assert.equal((st.counts as Record<string, number>).projects, 3); // api, web and sumonly
});

test('page and assets are served with a strict content security policy', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.body, /Memory timeline/);
  assert.match(String(page.headers['content-security-policy']), /default-src 'self'/);
  assert.equal((await get('/app.js')).status, 200);
  assert.equal((await get('/app.css')).status, 200);
  assert.match(String((await get('/app.js')).body), /textContent|createElement/);
  assert.doesNotMatch(String((await get('/app.js')).body), /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write/);
});

test('refuses other hosts, writes and bad input', async () => {
  assert.equal((await get('/api/status', { host: `evil.example:${port}` })).status, 421);
  assert.equal((await get('/api/status', { host: `localhost:${port}` })).status, 200);
  assert.equal((await get('/api/status', { method: 'POST' })).status, 405);
  assert.equal((await get('/api/feed?before=nope')).status, 400);
  assert.equal((await get('/api/feed?q=%21%21')).status, 400);
  assert.equal((await get('/api/item?kind=users&id=1')).status, 400);
  assert.equal((await get('/etc/passwd')).status, 404);
  assert.equal((await get('/../src/db.ts')).status, 404);
});

test('project endpoints serve the index, one project, and one sitting', async () => {
  const list = JSON.parse((await get('/api/projects')).body) as { project: string; observations: number }[];
  assert.deepEqual(list.map((p) => p.project).slice(0, 2).sort(), ['api', 'web']);
  assert.equal(list.find((p) => p.project === 'api')!.observations, 3); // skip row and the web project excluded

  const api = await json('/api/project?project=api');
  assert.equal(api.project, 'api');
  assert.equal(api.brief, null); // nothing compressed yet in this fixture
  type Day = { day: string; sessions: { session_id: string; anchor: number | null; requests: number }[] };
  const days = api.days as Day[];
  const sitting = days.flatMap((d) => d.sessions.map((s) => ({ ...s, day: d.day }))).find((s) => s.session_id === 's1')!;
  assert.equal(sitting.anchor, 7); // the summary that opens the sitting
  assert.equal(sitting.requests, 1);

  assert.equal((await get('/api/project?project=nope')).status, 404);
  assert.equal((await get('/api/project')).status, 400);

  const one = await json(`/api/project-session?project=api&session=s1&day=${sitting.day}`);
  const requests = one.requests as { summary: { id: number } | null; observations: { id: number }[] }[];
  // The fixture has no prompt numbers, so a request is a timestamp: the summary and two findings
  // share T0, and the finding a minute earlier is a request of its own, listed first.
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.summary!.id, 7);
  const ids = requests.flatMap((r) => r.observations.map((o) => o.id));
  assert.ok(ids.includes(1) && ids.includes(2) && ids.includes(5));
  assert.ok(!ids.includes(4), 'skip rows are never served');
  assert.ok(!ids.includes(3), 'another project never leaks in');
});

test('project endpoints reject a bad day and an unknown sitting', async () => {
  assert.equal((await get('/api/project-session?project=api&session=s1&day=nope')).status, 400);
  assert.equal((await get('/api/project-session?session=s1&day=2026-12-08')).status, 400);
  const missing = JSON.parse((await get('/api/project-session?project=api&session=nope&day=2026-12-08')).body);
  assert.equal(missing.error, 'no such sitting');
});

test('the projects page ships in the app and renders stored text safely', async () => {
  const js = String((await get('/app.js')).body);
  assert.match(js, /\/api\/projects/);
  assert.match(js, /\/api\/project-session/);
  assert.match(js, /Project brief/);
  assert.doesNotMatch(js, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write/);
});
