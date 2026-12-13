import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getMeta, openDb, setMeta, type Db } from '../src/db.ts';
import {
  BRIEF_MAX_CHARS, briefHealth, currentBrief, dueBriefs, hasBriefContent, localDay, parseBrief, pendingBriefs, refreshBriefs, renderBrief,
} from '../src/brief.ts';
import { ObserverError, type Observer, type ObserverRequest } from '../src/observer.ts';
import { buildContext } from '../src/context.ts';

const T0 = Date.UTC(2026, 11, 8, 10, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
let home: string;
let db: Db;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'amem-brief-'));
  process.env.AMEM_HOME = home;
  delete process.env.AMEM_BRIEF;
  db = openDb(join(home, 'amem.db'));
});

function obs(id: number, project: string, type: string, title: string, at: number, extra: { facts?: string[]; source?: string } = {}) {
  db.prepare(
    `INSERT INTO observations(id, session_id, project, type, title, subtitle, facts, created_at_epoch, source)
     VALUES (?, 's1', ?, ?, ?, 'sub', ?, ?, ?)`,
  ).run(id, project, type, title, JSON.stringify(extra.facts ?? []), at, extra.source ?? 'amem');
}
function sum(id: number, project: string, request: string, at: number, learned = 'learned it') {
  db.prepare("INSERT INTO summaries(id, session_id, project, request, investigated, learned, completed, created_at_epoch) VALUES (?, 's1', ?, ?, 'looked', ?, 'done', ?)")
    .run(id, project, request, learned, at);
}

const brief = {
  overview: 'A payments service.',
  architecture: ['src/api holds handlers'],
  decisions: ['Hold timed-out payouts — avoids double refunds (2026-12-01)'],
  gotchas: ['Webhook retries every 5 min (2026-12-02)'],
  conventions: ['Two-space indent'],
  open_work: ['Add reconciliation report'],
  recent: ['2026-12-08: fixed the Bridge refund'],
};

function observer(out: unknown = brief): Observer & { calls: ObserverRequest[] } {
  const calls: ObserverRequest[] = [];
  const fn = (async (req: ObserverRequest) => {
    calls.push(req);
    return out;
  }) as Observer & { calls: ObserverRequest[] };
  fn.calls = calls;
  return fn;
}

test('a project with new records becomes due, and a brief records the high-water marks', async () => {
  for (let i = 1; i <= 3; i++) obs(i, 'api', 'bugfix', `fix ${i}`, T0 + i * MIN);
  sum(10, 'api', 'Fix the refund', T0 + 5 * MIN);
  assert.deepEqual(dueBriefs(db, { now: T0 + HOUR, force: true }), ['api']);

  const o = observer();
  const r = await refreshBriefs(db, { observer: o, now: T0 + HOUR, force: true });
  assert.equal(r.status, 'done');
  assert.deepEqual(r.updated, ['api']);
  assert.equal(o.calls.length, 1);

  const row = currentBrief(db, 'api')!;
  assert.equal(row.through_obs_id, 3);
  assert.equal(row.through_sum_id, 10);
  assert.equal(row.folded, 4);
  assert.equal(row.since_epoch, T0 + MIN);
  assert.equal(row.brief.overview, 'A payments service.');
  assert.deepEqual(pendingBriefs(db).get('api'), undefined);
  assert.ok(briefHealth(db).lastSuccessAt);
});

test('the prompt carries the project, the date and the records, and no other project', async () => {
  obs(1, 'api', 'gotcha', 'Webhook retries every 5 minutes', T0, { facts: ['webhook.ts:20'] });
  obs(2, 'web', 'bugfix', 'other project finding', T0);
  sum(10, 'api', 'Investigate refunds', T0 + MIN);
  const o = observer();
  await refreshBriefs(db, { observer: o, now: T0 + HOUR, force: true, project: 'api' });
  const prompt = o.calls[0]!.prompt;
  assert.match(prompt, /^Project: api$/m);
  assert.match(prompt, /CURRENT BRIEF: none yet/);
  assert.match(prompt, /gotcha: Webhook retries every 5 minutes/);
  assert.match(prompt, /webhook\.ts:20/);
  assert.match(prompt, /REQUEST Investigate refunds/);
  assert.doesNotMatch(prompt, /other project finding/);
  // The schema is the structured-output contract handed to the CLI.
  assert.deepEqual(o.calls[0]!.schema, (await import('../src/brief.ts')).BRIEF_SCHEMA);
});

test('the next brief merges the current one and only the records written since', async () => {
  obs(1, 'api', 'decision', 'Hold payouts', T0);
  sum(10, 'api', 'First request', T0 + MIN);
  const first = observer();
  await refreshBriefs(db, { observer: first, now: T0 + HOUR, force: true });

  obs(2, 'api', 'gotcha', 'Retries every 5 minutes', T0 + 2 * HOUR);
  sum(11, 'api', 'Second request', T0 + 2 * HOUR);
  const o = observer({ ...brief, recent: ['2026-12-08: second thing'] });
  await refreshBriefs(db, { observer: o, now: T0 + 3 * HOUR, force: true });

  const prompt = o.calls[0]!.prompt;
  assert.match(prompt, /CURRENT BRIEF \(written .*none of the memory below is in it yet\)/);
  assert.match(prompt, /What it is: A payments service\./); // the current brief is in the prompt
  assert.match(prompt, /Retries every 5 minutes/);
  assert.doesNotMatch(prompt, /Hold payouts\b.*\n.*First request/); // already folded in, not repeated
  assert.match(prompt, /2 records written since the current brief/);

  const row = currentBrief(db, 'api')!;
  assert.equal(row.through_obs_id, 2);
  assert.equal(row.through_sum_id, 11);
  assert.deepEqual(row.brief.recent, ['2026-12-08: second thing']);
  // The superseded version is kept, newest first.
  assert.equal((db.prepare('SELECT count(*) AS n FROM briefs').get() as { n: number }).n, 2);
});

test('a project waits for enough new records, unless a few have waited a long time', () => {
  for (let i = 1; i <= 3; i++) obs(i, 'api', 'bugfix', `fix ${i}`, T0 + i * MIN);
  // Three records are not enough...
  assert.deepEqual(dueBriefs(db, { now: T0 + 2 * HOUR }), []);
  // ...until the oldest has waited past the catch-up window.
  assert.deepEqual(dueBriefs(db, { now: T0 + 7 * HOUR }), ['api']);
  assert.deepEqual(dueBriefs(db, { now: T0 + MIN, minRecords: 3 }), ['api']);
});

test('the first brief samples a long history instead of the first page of it', async () => {
  // 400 observations over months, plus a decision at the very start that must survive.
  for (let i = 1; i <= 400; i++) obs(i, 'big', 'discovery', `finding ${i} ${'z'.repeat(60)}`, T0 + i * HOUR);
  obs(1000, 'big', 'decision', 'Chose Postgres over Mongo', T0 + MIN);
  const o = observer();
  await refreshBriefs(db, { observer: o, now: T0 + 500 * HOUR, force: true, chars: 20_000 });
  const prompt = o.calls[0]!.prompt;
  assert.match(prompt, /a sample spread across the whole history/);
  assert.match(prompt, /Chose Postgres over Mongo/);
  assert.match(prompt, /finding 400/); // the newest work is there in detail
  assert.doesNotMatch(prompt, /finding 2 /); // but not everything
  assert.ok(o.calls[0]!.prompt.length < 40_000);
  const row = currentBrief(db, 'big')!;
  assert.equal(row.through_obs_id, 1000); // the sample still covers the whole history
});

test('what does not fit a merge stays pending for the next run', async () => {
  obs(1, 'api', 'decision', 'first', T0);
  await refreshBriefs(db, { observer: observer(), now: T0 + HOUR, force: true });
  for (let i = 2; i <= 60; i++) obs(i, 'api', 'change', `change ${i} ${'y'.repeat(400)}`, T0 + i * MIN);
  await refreshBriefs(db, { observer: observer(), now: T0 + 2 * HOUR, force: true, chars: 4_000 });
  const row = currentBrief(db, 'api')!;
  assert.ok(row.through_obs_id < 60);
  assert.deepEqual(pendingBriefs(db).get('api')!.records, 60 - row.through_obs_id);
});

test('a brief is redacted, bounded and trimmed to the size limit', () => {
  const b = parseBrief({
    overview: 'x'.repeat(2_000),
    architecture: Array.from({ length: 40 }, (_, i) => `a${i} ${'y'.repeat(400)}`),
    decisions: ['key ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    gotchas: 'not a list',
    conventions: [42, 'kept'],
    open_work: [],
    recent: ['r1'],
  });
  assert.doesNotMatch(b.decisions[0]!, /ghp_/);
  assert.match(b.decisions[0]!, /\[REDACTED\]/);
  assert.equal(b.overview.length, 700);
  assert.ok(b.architecture.length <= 12);
  assert.deepEqual(b.gotchas, []);
  assert.deepEqual(b.conventions, ['kept']);
  assert.ok(JSON.stringify(b).length <= BRIEF_MAX_CHARS + 1_000);
  assert.ok(renderBrief(b).length <= BRIEF_MAX_CHARS + 200);
  assert.throws(() => parseBrief(null), ObserverError);
  assert.equal(hasBriefContent(parseBrief({ overview: '', architecture: [], decisions: [], gotchas: [], conventions: [], open_work: [], recent: [] })), false);
});

test('the brief is the first thing a new session reads, and the timeline only adds what is newer', async () => {
  obs(1, 'api', 'decision', 'Hold timed-out payouts', T0);
  sum(10, 'api', 'Old request', T0 + MIN);
  await refreshBriefs(db, { observer: observer(), now: T0 + HOUR, force: true });
  obs(2, 'api', 'gotcha', 'Brand new trap', T0 + 2 * HOUR);
  obs(3, 'other', 'bugfix', 'Elsewhere', T0 + 2 * HOUR);

  const text = buildContext(db, { project: 'api', sessionId: 'me', now: T0 + 3 * HOUR, timeZone: 'UTC' });
  assert.match(text, /## Project brief \(memory since Dec 8, 2026, compressed 2 h ago\)/);
  assert.match(text, /What it is: A payments service\./);
  assert.match(text, /- Hold timed-out payouts — avoids double refunds \(2026-12-01\)/);
  assert.match(text, /## Since the brief/);
  assert.match(text, /2 .*Brand new trap/);
  assert.doesNotMatch(text, /Old request/); // compressed into the brief, not repeated
  assert.doesNotMatch(text, /Elsewhere/);
  assert.ok(text.indexOf('## Project brief') < text.indexOf('## Since the brief'));
});

test('without a brief the context is still the recent timeline', () => {
  obs(1, 'api', 'bugfix', 'Fixed A', T0);
  const text = buildContext(db, { project: 'api', now: T0 + HOUR, timeZone: 'UTC' });
  assert.match(text, /## Recent timeline/);
  assert.doesNotMatch(text, /Project brief/);
});

test('a failing brief is reported but never stops memory from being read', async () => {
  obs(1, 'api', 'bugfix', 'Fixed A', T0);
  const failing: Observer = async () => {
    throw new ObserverError('auth', 'not logged in');
  };
  const r = await refreshBriefs(db, { observer: failing, now: T0 + HOUR, force: true });
  assert.equal(r.status, 'failed');
  assert.equal(currentBrief(db, 'api'), null);
  assert.deepEqual(pendingBriefs(db).get('api')!.records, 1); // still waiting, not lost

  const health = briefHealth(db);
  assert.equal(health.failing, true);
  assert.equal(health.error!.message, 'not logged in');
  assert.equal((getMeta<{ consecutive: number }>(db, 'brief_last_error')!).consecutive, 1);

  // Backoff, exactly like the processor: the next attempt is a minute later.
  const ok = observer();
  assert.equal((await refreshBriefs(db, { observer: ok, now: T0 + HOUR + 30_000 })).status, 'backoff');
  assert.equal(ok.calls.length, 0);
  assert.equal((await refreshBriefs(db, { observer: ok, now: T0 + HOUR + 2 * MIN, force: true })).status, 'done');
  assert.equal(briefHealth(db).failing, false);
  assert.doesNotMatch(buildContext(db, { project: 'api', now: T0 + HOUR + 2 * MIN, timeZone: 'UTC' }), /Project briefs not updating/);
});

test('the brief shares the processor lock, and AMEM_BRIEF=0 turns it off', async () => {
  obs(1, 'api', 'bugfix', 'Fixed A', T0);
  const { acquireLock, releaseLock } = await import('../src/processor.ts');
  assert.equal(acquireLock(), true);
  assert.equal((await refreshBriefs(db, { observer: observer(), now: T0 + HOUR, force: true })).status, 'locked');
  releaseLock();
  process.env.AMEM_BRIEF = '0';
  assert.equal((await refreshBriefs(db, { observer: observer(), now: T0 + HOUR, force: true })).status, 'disabled');
  assert.equal(currentBrief(db, 'api'), null);
});

test('localDay names the calendar day the work happened on', () => {
  const at = new Date(2026, 11, 11, 23, 30).getTime();
  assert.equal(localDay(at), '2026-12-11');
});

test('a saved note is marked so the brief model keeps it', async () => {
  obs(1, 'api', 'discovery', 'Deploys need the VPN', T0, { source: 'manual' });
  const o = observer();
  await refreshBriefs(db, { observer: o, now: T0 + HOUR, force: true });
  assert.match(o.calls[0]!.prompt, /Deploys need the VPN.*\[saved by the user\]/);
  assert.match(o.calls[0]!.system, /never drop them/);
});

test('a saved note carries its body, bounded and redacted, not just its title', async () => {
  const body = `Deploys need the VPN. ${'detail '.repeat(400)}token ghp_abcdefghijklmnopqrstuvwxyz0123456789`;
  db.prepare(
    `INSERT INTO observations(id, session_id, project, type, title, narrative, facts, created_at_epoch, source)
     VALUES (1, 's1', 'api', 'discovery', 'Deploys need the VPN', ?, '[]', ?, 'manual')`,
  ).run(body, T0);
  const o = observer();
  await refreshBriefs(db, { observer: o, now: T0 + HOUR, force: true });
  const prompt = o.calls[0]!.prompt;
  assert.match(prompt, /note: Deploys need the VPN\. detail detail/);
  assert.doesNotMatch(prompt, /ghp_/);
  const line = prompt.split('\n').find((l) => l.includes('[saved by the user]'))!;
  assert.ok(line.length < 1_400); // one note cannot crowd out the rest of the material
});

test('the first brief keeps saved notes even when the history is sampled', async () => {
  for (let i = 1; i <= 400; i++) obs(i, 'big', 'discovery', `finding ${i} ${'z'.repeat(60)}`, T0 + i * HOUR);
  // A note the developer saved in the middle of the history, which sampling would otherwise drop.
  db.prepare(
    `INSERT INTO observations(id, session_id, project, type, title, narrative, facts, created_at_epoch, source)
     VALUES (1000, 's1', 'big', 'gotcha', 'Never run migrations on Friday', 'Never run migrations on Friday: the backup window is Saturday.', '[]', ?, 'manual')`,
  ).run(T0 + 200 * HOUR);
  const o = observer();
  await refreshBriefs(db, { observer: o, now: T0 + 500 * HOUR, force: true, chars: 20_000 });
  const prompt = o.calls[0]!.prompt;
  assert.match(prompt, /Never run migrations on Friday/);
  assert.match(prompt, /the backup window is Saturday/);
  assert.equal(currentBrief(db, 'big')!.through_obs_id, 1000);
});

test('a stuck brief failure is summarised in the session-start health line', async () => {
  obs(1, 'api', 'bugfix', 'Fixed A', T0);
  await refreshBriefs(db, { observer: async () => { throw new ObserverError('unavailable', 'timed out'); }, now: T0 + HOUR, force: true });
  setMeta(db, 'processor_last_success', { at: T0 + HOUR });
  assert.match(buildContext(db, { project: 'api', now: T0 + 2 * HOUR, timeZone: 'UTC' }), /Project briefs not updating \(last attempt 1 h ago\)/);
});
