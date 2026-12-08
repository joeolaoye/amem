import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getMeta, openDb, type Db } from '../src/db.ts';
import { toEvent, writeEvent, type HookInput } from '../src/capture.ts';
import { acquireLock, backoffMs, chunkTurn, collectTurns, processEvents, releaseLock } from '../src/processor.ts';
import { ObserverError, type Observer, type ObserverRequest } from '../src/observer.ts';

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const MIN = 60_000;
let home: string;
let db: Db;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'amem-proc-'));
  process.env.AMEM_HOME = home;
  db = openDb(join(home, 'amem.db'));
});

function ev(session: string, event: string, at: number, extra: Partial<HookInput> = {}): void {
  writeEvent(db, toEvent({ session_id: session, cwd: '/nowhere/proj', ...extra } as HookInput, event, at));
}

function turn(session: string, start: number, prompt = 'fix the login bug'): void {
  ev(session, 'UserPromptSubmit', start, { prompt });
  ev(session, 'PostToolUse', start + 1000, { tool_name: 'Read', tool_input: { file_path: '/r/a.ts' }, tool_response: 'const a = 1' });
  ev(session, 'Stop', start + 2000, { last_assistant_message: 'Fixed it.' });
}

const okOutput = {
  observations: [
    {
      type: 'bugfix', title: 'Login failed because the token check was inverted', subtitle: 'auth.ts',
      narrative: 'The check used !valid.', facts: ['auth.ts:12 had !valid'], concepts: ['problem-solution'],
      files_read: ['/r/a.ts'], files_modified: [],
    },
  ],
  summary: { request: 'Fix the login bug', investigated: 'auth.ts', learned: 'inverted check', completed: 'fixed', next_steps: '' },
};

function mockObserver(out: unknown = okOutput): Observer & { calls: ObserverRequest[] } {
  const calls: ObserverRequest[] = [];
  const fn = (async (req: ObserverRequest) => {
    calls.push(req);
    return out;
  }) as Observer & { calls: ObserverRequest[] };
  fn.calls = calls;
  return fn;
}

const unprocessed = () => (db.prepare('SELECT count(*) AS n FROM events WHERE processed_at_epoch IS NULL').get() as { n: number }).n;

test('collectTurns splits at prompts, closes on Stop, and leaves an active turn open', () => {
  turn('s1', NOW - 10 * MIN);
  ev('s1', 'UserPromptSubmit', NOW - MIN, { prompt: 'second' });
  ev('s1', 'PostToolUse', NOW - MIN + 500, { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: 'x' });
  const turns = collectTurns(db, NOW, 30 * MIN);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0]!.events.map((e) => e.event), ['UserPromptSubmit', 'PostToolUse', 'Stop']);
});

test('collectTurns closes an abandoned turn after the idle window', () => {
  ev('s1', 'UserPromptSubmit', NOW - 45 * MIN, { prompt: 'crashed midway' });
  ev('s1', 'PostToolUse', NOW - 44 * MIN, { tool_name: 'Read', tool_input: {}, tool_response: '' });
  assert.equal(collectTurns(db, NOW, 30 * MIN).length, 1);
  assert.equal(collectTurns(db, NOW, 60 * MIN).length, 0);
});

test('processEvents stores observations and a summary, and marks the events processed', async () => {
  turn('s1', NOW - 10 * MIN);
  const observer = mockObserver();
  const r = await processEvents(db, { observer, now: NOW });
  assert.equal(r.status, 'done');
  assert.equal(r.turns, 1);
  assert.equal(r.observations, 1);
  assert.equal(r.summaries, 1);
  assert.equal(unprocessed(), 0);
  assert.match(observer.calls[0]!.prompt, /USER PROMPT: fix the login bug/);
  assert.match(observer.calls[0]!.prompt, /TOOL Read/);
  assert.match(observer.calls[0]!.prompt, /ASSISTANT FINAL MESSAGE: Fixed it\./);
  const o = db.prepare('SELECT * FROM observations').get() as Record<string, unknown>;
  assert.equal(o.project, 'proj');
  assert.equal(o.type, 'bugfix');
  assert.equal(o.prompt_number, 1);
  assert.equal(o.created_at_epoch, NOW - 10 * MIN + 2000);
  assert.equal(o.source, 'amem');
  const hit = db.prepare("SELECT rowid FROM observations_fts WHERE observations_fts MATCH 'inverted'").all();
  assert.equal(hit.length, 1);
  assert.ok(getMeta(db, 'processor_last_success'));
});

test('processEvents redacts secrets the model echoes back', async () => {
  turn('s1', NOW - 10 * MIN);
  const leaky = structuredClone(okOutput);
  leaky.observations[0]!.facts = ['key was AKIAABCDEFGHIJKLMNOP'];
  leaky.summary.learned = 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  await processEvents(db, { observer: mockObserver(leaky), now: NOW });
  const all = JSON.stringify(db.prepare('SELECT o.facts, s.learned FROM observations o, summaries s').all());
  assert.doesNotMatch(all, /AKIAABCDEFGHIJKLMNOP|ghp_abc/);
  assert.match(all, /\[REDACTED\]/);
});

test('turns with nothing to remember are marked processed without a model call', async () => {
  ev('s1', 'SessionStart', NOW - 10 * MIN, { source: 'startup' });
  ev('s1', 'SessionEnd', NOW - 9 * MIN);
  const observer = mockObserver();
  const r = await processEvents(db, { observer, now: NOW });
  assert.equal(observer.calls.length, 0);
  assert.equal(r.skipped, 1);
  assert.equal(unprocessed(), 0);
});

test('a failing observer keeps events, records the error, and backs off', async () => {
  turn('s1', NOW - 10 * MIN);
  const failing: Observer = async () => {
    throw new ObserverError('auth', 'not logged in');
  };
  const r1 = await processEvents(db, { observer: failing, now: NOW });
  assert.equal(r1.status, 'failed');
  assert.equal(unprocessed(), 3);
  const err = getMeta<{ kind: string; consecutive: number; next_attempt_at: number }>(db, 'processor_last_error')!;
  assert.equal(err.kind, 'auth');
  assert.equal(err.next_attempt_at, NOW + MIN);

  const observer = mockObserver();
  assert.equal((await processEvents(db, { observer, now: NOW + 30_000 })).status, 'backoff');
  assert.equal(observer.calls.length, 0);

  await processEvents(db, { observer: failing, now: NOW + 2 * MIN });
  assert.equal(getMeta<{ consecutive: number }>(db, 'processor_last_error')!.consecutive, 2);

  const r3 = await processEvents(db, { observer, now: NOW + 2 * MIN + 1000, force: true });
  assert.equal(r3.status, 'done');
  assert.equal(unprocessed(), 0);
});

test('backoff doubles from one minute and caps at thirty', () => {
  assert.equal(backoffMs(1), MIN);
  assert.equal(backoffMs(3), 4 * MIN);
  assert.equal(backoffMs(20), 30 * MIN);
});

test('the lock blocks a second run and is taken over from a dead holder', async () => {
  assert.equal(acquireLock(), true);
  assert.equal(acquireLock(), false);
  turn('s1', NOW - 10 * MIN);
  assert.equal((await processEvents(db, { observer: mockObserver(), now: NOW })).status, 'locked');
  releaseLock();
  writeFileSync(join(home, 'process.lock'), '999999999');
  assert.equal(acquireLock(), true);
  releaseLock();
  assert.equal(existsSync(join(home, 'process.lock')), false);
});

test('long turns are split into parts and the last part supplies the summary', async () => {
  ev('s1', 'UserPromptSubmit', NOW - 10 * MIN, { prompt: 'big job' });
  for (let i = 0; i < 6; i++) {
    ev('s1', 'PostToolUse', NOW - 10 * MIN + i + 1, { tool_name: 'Bash', tool_input: { command: `step ${i}` }, tool_response: 'y'.repeat(1400) });
  }
  ev('s1', 'Stop', NOW - 9 * MIN, { last_assistant_message: 'done' });
  let n = 0;
  const observer: Observer = async () => ({ ...okOutput, summary: { ...okOutput.summary, request: `part ${++n}` } });
  const r = await processEvents(db, { observer, now: NOW, chunkChars: 4000 });
  assert.ok(n > 1);
  assert.equal(r.observations, n);
  assert.equal((db.prepare('SELECT request FROM summaries').get() as { request: string }).request, `part ${n}`);
});

test('chunkTurn keeps order and respects the size limit', () => {
  const chunks = chunkTurn(['a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30)], 70);
  assert.deepEqual(chunks.map((c) => c[0]), ['a', 'c']);
  assert.ok(chunks.every((c) => c.length <= 70));
});

test('a request the model keeps mishandling is set aside after three bad answers', async () => {
  turn('s1', NOW - 20 * MIN, 'poison');
  turn('s1', NOW - 10 * MIN, 'fine');
  const observer: Observer = async (req) => {
    if (req.prompt.includes('poison')) throw new ObserverError('bad_output', 'no structured output');
    return okOutput;
  };
  for (let i = 0; i < 2; i++) {
    assert.equal((await processEvents(db, { observer, now: NOW + i * MIN, force: true })).status, 'failed');
  }
  const r = await processEvents(db, { observer, now: NOW + 5 * MIN, force: true });
  assert.equal(r.status, 'done');
  assert.equal(r.skipped, 1);
  assert.equal(r.turns, 1);
  assert.equal(unprocessed(), 0);
  assert.equal(getMeta<number[]>(db, 'processor_skipped_turns')!.length, 1);
});

test('a request that keeps timing out is retried in smaller parts, then set aside', async () => {
  ev('s1', 'UserPromptSubmit', NOW - 20 * MIN, { prompt: 'huge' });
  for (let i = 0; i < 40; i++) {
    ev('s1', 'PostToolUse', NOW - 20 * MIN + i + 1, { tool_name: 'Bash', tool_input: { command: `step ${i}` }, tool_response: 'z'.repeat(9000) });
  }
  ev('s1', 'Stop', NOW - 19 * MIN, { last_assistant_message: 'done' });
  turn('s1', NOW - 10 * MIN, 'small');
  const sizes: number[] = [];
  const observer: Observer = async (req) => {
    if (req.prompt.includes('huge')) {
      sizes.push(req.prompt.length);
      throw new ObserverError('unavailable', 'claude CLI timed out after 240s');
    }
    return okOutput;
  };
  const statuses: string[] = [];
  for (let i = 0; i < 6; i++) statuses.push((await processEvents(db, { observer, now: NOW + i * MIN, force: true, chunkChars: 40_000 })).status);
  assert.deepEqual(statuses, ['failed', 'failed', 'failed', 'failed', 'failed', 'done']);
  assert.ok(sizes[0]! > sizes[1]! && sizes[1]! > sizes[2]! && sizes[2]! >= sizes[5]!, `part sizes should shrink: ${sizes.join(',')}`);
  assert.ok(sizes[0]! > 30_000 && sizes[2]! <= 10_100, `40k first, 10k floor: ${sizes.join(',')}`);
  assert.equal(unprocessed(), 0);
  assert.equal(getMeta<number[]>(db, 'processor_skipped_turns')!.length, 1);
});

test('a login failure never sets a request aside', async () => {
  turn('s1', NOW - 10 * MIN);
  const observer: Observer = async () => {
    throw new ObserverError('auth', 'not logged in');
  };
  for (let i = 0; i < 8; i++) await processEvents(db, { observer, now: NOW + i * MIN, force: true });
  assert.equal(unprocessed(), 3);
  assert.equal(getMeta(db, 'processor_skipped_turns'), undefined);
});
