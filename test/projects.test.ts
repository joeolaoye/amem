import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../src/db.ts';
import { listProjects, projectOverview, sessionRequests, isDay } from '../src/projects.ts';
import { listProjectsIndex, projectBriefText, projectHistoryText } from '../src/recall.ts';

// Local wall-clock times, because the grouping is by local day.
const at = (y: number, m: number, d: number, h: number, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const NOW = at(2026, 12, 12, 12);

let db: Db;
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'amem-proj-'));
  process.env.AMEM_HOME = home;
  db = openDb(join(home, 'amem.db'));
});

let nextObs = 1;
function obs(id: number, project: string, type: string, title: string, t: number, sessionId: string | null = 'sess-a', promptNumber: number | null = 1) {
  db.prepare(
    'INSERT INTO observations(id, session_id, project, type, title, subtitle, prompt_number, created_at_epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, sessionId, project, type, title, null, promptNumber, t);
  nextObs = Math.max(nextObs, id + 1);
}
function sum(id: number, project: string, request: string, t: number, sessionId: string | null = 'sess-a', promptNumber: number | null = 1) {
  db.prepare(
    'INSERT INTO summaries(id, session_id, project, request, learned, prompt_number, created_at_epoch) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, sessionId, project, request, 'learned', promptNumber, t);
}

test('projects are listed with counts, sources and the hooks table is not required', () => {
  // Imported memory has no row in `sessions`, and sessions can span weeks: both must still group.
  sum(1, 'shop', 'Set up the storefront', at(2026, 12, 2, 9));
  obs(2, 'shop', 'feature', 'Cart drawer', at(2026, 12, 2, 9, 1));
  obs(3, 'shop', 'gotcha', 'Stripe webhook order', at(2026, 12, 11, 15));
  sum(4, 'shop', 'Fix totals', at(2026, 12, 11, 15, 1));
  obs(5, 'api', 'bugfix', 'Bridge fix', at(2026, 12, 10, 10));

  const list = listProjects(db);
  assert.deepEqual(list.map((p) => p.project), ['shop', 'api']); // most recently active first
  const shop = list[0]!;
  assert.equal(shop.observations, 2);
  assert.equal(shop.summaries, 2);
  assert.equal(shop.sessions, 1); // the one session id both records share
  assert.equal(shop.firstAt, at(2026, 12, 2, 9));
  assert.equal(shop.lastAt, at(2026, 12, 11, 15, 1));
  assert.deepEqual(shop.types, { feature: 1, gotcha: 1 });
  assert.equal(shop.brief, null);
  assert.equal(shop.pending, 4); // nothing has been compressed yet
});

test('a project is split into sittings by day, so a long session is not one blob', () => {
  obs(1, 'shop', 'feature', 'first day finding', at(2026, 12, 2, 9));
  sum(2, 'shop', 'First day request', at(2026, 12, 2, 9, 5));
  obs(3, 'shop', 'bugfix', 'second day finding', at(2026, 12, 11, 15));
  sum(4, 'shop', 'Second day request', at(2026, 12, 11, 15, 5));

  const o = projectOverview(db, 'shop', NOW)!;
  assert.deepEqual(o.days.map((d) => d.day), ['2026-12-11', '2026-12-02']); // newest first
  assert.equal(o.days[0]!.sessions.length, 1);
  const sitting = o.days[0]!.sessions[0]!;
  assert.equal(sitting.session_id, 'sess-a');
  assert.equal(sitting.requests, 1);
  assert.equal(sitting.observations, 1);
  assert.equal(sitting.title, 'Second day request');
  assert.equal(sitting.anchor, 4); // the summary to open the sitting with
  assert.equal(sitting.firstAt, at(2026, 12, 11, 15));
  assert.equal(projectOverview(db, 'nope'), null);
});

test('a day without request summaries is titled by its first finding', () => {
  obs(1, 'shop', 'discovery', 'Found the config loader', at(2026, 12, 11, 9));
  const sitting = projectOverview(db, 'shop', NOW)!.days[0]!.sessions[0]!;
  assert.equal(sitting.title, 'Found the config loader');
  assert.equal(sitting.requests, 0);
  assert.equal(sitting.anchor, null);
});

test('live and branch come from the hooks table when there is a row for the session', () => {
  obs(1, 'shop', 'bugfix', 'fix', at(2026, 12, 12, 11));
  db.prepare('INSERT INTO sessions(session_id, project, cwd, branch, started_at_epoch, last_seen_epoch) VALUES (?, ?, ?, ?, ?, ?)')
    .run('sess-a', 'shop', '/code/shop', 'fix/cart', at(2026, 12, 12, 10), NOW - 5 * 60_000);
  const s = projectOverview(db, 'shop', NOW)!.days[0]!.sessions[0]!;
  assert.equal(s.live, true);
  assert.equal(s.branch, 'fix/cart');
  assert.equal(s.cwd, '/code/shop');
  const p = listProjects(db)[0]!;
  assert.deepEqual(p.cwds, ['/code/shop']);
  assert.deepEqual(p.branches, ['fix/cart']);
});

test('one sitting lists its requests in order, each with the observations written for it', () => {
  const day = '2026-12-11';
  sum(10, 'shop', 'Add the cart drawer', at(2026, 12, 11, 9), 'sess-a', 1);
  obs(11, 'shop', 'feature', 'Cart drawer added', at(2026, 12, 11, 9, 2), 'sess-a', 1);
  obs(12, 'shop', 'gotcha', 'Drawer state resets', at(2026, 12, 11, 9, 3), 'sess-a', 1);
  sum(13, 'shop', 'Fix totals', at(2026, 12, 11, 10), 'sess-a', 2);
  obs(14, 'shop', 'bugfix', 'Totals use integers', at(2026, 12, 11, 10, 2), 'sess-a', 2);
  obs(15, 'shop', 'skip', 'hidden', at(2026, 12, 11, 10, 3), 'sess-a', 2);
  // Another day and another project must not leak in.
  obs(16, 'shop', 'feature', 'next day', at(2026, 12, 12, 9), 'sess-a', 3);
  obs(17, 'api', 'feature', 'other project', at(2026, 12, 11, 9), null, 1);

  const requests = sessionRequests(db, 'shop', 'sess-a', day);
  assert.deepEqual(requests.map((r) => r.summary?.request), ['Add the cart drawer', 'Fix totals']);
  assert.deepEqual(requests[0]!.observations.map((o) => o.id), [11, 12]);
  assert.deepEqual(requests[1]!.observations.map((o) => o.id), [14]);
  assert.equal(requests[0]!.promptNumber, 1);
  assert.equal(requests[0]!.summaries, 1);

  // Records captured without a session id form their own sitting.
  const loose = sessionRequests(db, 'api', null, day);
  assert.deepEqual(loose.flatMap((r) => r.observations.map((o) => o.id)), [17]);

  assert.throws(() => sessionRequests(db, 'shop', 'sess-a', 'yesterday'), RangeError);
  assert.equal(isDay('2026-12-11'), true);
  assert.equal(isDay('2026-12-11x'), false);
});

test('without a prompt number, records sharing a timestamp still form one request', () => {
  const t = at(2026, 12, 11, 9);
  obs(1, 'x', 'feature', 'a', t, 's1', null);
  obs(2, 'x', 'feature', 'b', t, 's1', null);
  const requests = sessionRequests(db, 'x', 's1', '2026-12-11');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.observations.map((o) => o.id), [1, 2]);
});

test('the project index and history read as text for the model', () => {
  sum(1, 'shop', 'Set up the storefront', at(2026, 12, 11, 9));
  obs(2, 'shop', 'gotcha', 'Stripe webhook order', at(2026, 12, 11, 9, 1));
  const index = listProjectsIndex(db, NOW);
  assert.match(index, /^- shop · 1 observation · 1 request summary · 1 session/m);
  assert.match(index, /last active \d+ h ago/);
  assert.match(index, /no brief yet \(2 records waiting for one\)/);
  assert.doesNotMatch(index, /ago ago|\b1 observations\b/);

  const brief = projectBriefText(db, 'shop', NOW);
  assert.match(brief, /No brief for shop yet: 2 records are waiting/);
  assert.match(listProjectsIndex(db, NOW), /no brief yet/);

  const history = projectHistoryText(db, 'shop', 5, NOW);
  assert.match(history, /Sittings in shop, newest first \(1 in total, over 1 day\)/);
  assert.match(history, /^- 2026-12-11 9:00 AM–9:01 AM · session sess-a · 1 request, 1 observation · S1: "Set up the storefront"$/m);
  assert.match(projectHistoryText(db, 'nope'), /No memory recorded for nope/);
});

test('an empty database reads cleanly', () => {
  assert.deepEqual(listProjects(db), []);
  assert.equal(listProjectsIndex(db), 'No projects with memory yet.');
  assert.equal(sessionRequests(db, 'x', null, '2026-12-11').length, 0);
});
