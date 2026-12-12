import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../src/db.ts';
import { drainSpool, spoolEvent, spoolPath, toEvent, writeEvent } from '../src/capture.ts';
import { repoInfo } from '../src/project.ts';
import { REDACTED } from '../src/redact.ts';

let home: string;
let repo: string;
let db: Db;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'amem-test-'));
  process.env.AMEM_HOME = home;
  repo = join(home, 'work', 'my-repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/x\n');
  db = openDb(join(home, 'amem.db'));
});

test('repoInfo finds the repo and branch from a subdirectory', () => {
  mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
  assert.deepEqual(repoInfo(join(repo, 'src', 'deep')), { project: 'my-repo', branch: 'feat/x' });
});

test('repoInfo maps a worktree to its main repo name', () => {
  const wtGit = join(repo, '.git', 'worktrees', 'wt1');
  mkdirSync(wtGit, { recursive: true });
  writeFileSync(join(wtGit, 'HEAD'), 'ref: refs/heads/fix/y\n');
  const wt = join(home, 'elsewhere', 'wt1');
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, '.git'), `gitdir: ${wtGit}\n`);
  assert.deepEqual(repoInfo(wt), { project: 'my-repo', branch: 'fix/y' });
});

test('repoInfo reports detached HEAD and non-repo folders', () => {
  writeFileSync(join(repo, '.git', 'HEAD'), `${'a'.repeat(40)}\n`);
  assert.equal(repoInfo(repo).branch, 'detached@aaaaaaaaa');
  const plain = join(home, 'plain');
  mkdirSync(plain);
  assert.equal(repoInfo(plain).branch, null);
});

test('drops tool output of secret files and secret-printing commands', () => {
  const read = toEvent(
    { session_id: 's', cwd: repo, tool_name: 'Read', tool_input: { file_path: join(repo, '.env') }, tool_response: 'X=1' },
    'PostToolUse',
  );
  assert.equal(read.payload.tool_response, REDACTED);

  const bash = toEvent(
    { session_id: 's', cwd: repo, tool_name: 'Bash', tool_input: { command: 'cat .env.local | head' }, tool_response: { stdout: 'A=b' } },
    'PostToolUse',
  );
  assert.equal(bash.payload.tool_response, REDACTED);

  const doppler = toEvent(
    { session_id: 's', cwd: repo, tool_name: 'Bash', tool_input: { command: 'doppler secrets --plain' }, tool_response: 'x' },
    'PostToolUse',
  );
  assert.equal(doppler.payload.tool_response, REDACTED);

  const write = toEvent(
    { session_id: 's', cwd: repo, tool_name: 'Write', tool_input: { file_path: 'a/.env', content: 'K=v' } },
    'PostToolUse',
  );
  assert.equal((write.payload.tool_input as Record<string, unknown>).content, REDACTED);
});

test('keeps ordinary tool output and strips transcript_path', () => {
  const e = toEvent(
    { session_id: 's', cwd: repo, transcript_path: '/x.jsonl', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: 'a\nb' },
    'PostToolUse',
  );
  assert.equal(e.payload.tool_response, 'a\nb');
  assert.ok(!('transcript_path' in e.payload));
  assert.equal(e.project, 'my-repo');
  assert.equal(e.branch, 'feat/x');
});

test('truncates huge strings but keeps head and tail', () => {
  const big = `HEAD${'x'.repeat(50_000)}TAIL`;
  const e = toEvent({ session_id: 's', cwd: repo, tool_name: 'Read', tool_response: big }, 'PostToolUse');
  const out = e.payload.tool_response as string;
  assert.ok(out.length < 9_000);
  assert.ok(out.startsWith('HEAD') && out.endsWith('TAIL') && out.includes('chars cut'));
});

test('missing fields fall back instead of throwing', () => {
  const e = toEvent({}, 'Stop');
  assert.equal(e.session_id, 'unknown');
  assert.equal(e.project, 'unknown');
  assert.equal(e.event, 'Stop');
  writeEvent(db, e);
});

test('writeEvent tracks the session lifecycle and numbers prompts', () => {
  const base = { session_id: 'sess-1', cwd: repo };
  writeEvent(db, toEvent({ ...base, hook_event_name: 'SessionStart', source: 'startup' }, 'SessionStart', 1000));
  writeEvent(db, toEvent({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'first ask' }, 'UserPromptSubmit', 2000));
  writeEvent(db, toEvent({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'second ask' }, 'UserPromptSubmit', 3000));
  writeEvent(db, toEvent({ ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash' }, 'PostToolUse', 4000));

  const s = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get('sess-1') as Record<string, unknown>;
  assert.equal(s.prompt_count, 2);
  assert.equal(s.last_prompt, 'second ask');
  assert.equal(s.last_tool, 'Bash');
  assert.equal(s.branch, 'feat/x');
  assert.equal(s.started_at_epoch, 1000);
  assert.equal(s.ended_at_epoch, null);

  const prompts = db.prepare('SELECT prompt_number, text FROM prompts ORDER BY id').all();
  assert.deepEqual(prompts.map((p) => ({ ...p })), [
    { prompt_number: 1, text: 'first ask' },
    { prompt_number: 2, text: 'second ask' },
  ]);

  writeEvent(db, toEvent({ ...base, hook_event_name: 'SessionEnd' }, 'SessionEnd', 5000));
  assert.equal((db.prepare('SELECT ended_at_epoch e FROM sessions').get() as { e: number }).e, 5000);
  writeEvent(db, toEvent({ ...base, hook_event_name: 'SessionStart', source: 'resume' }, 'SessionStart', 6000));
  assert.equal((db.prepare('SELECT ended_at_epoch e FROM sessions').get() as { e: number | null }).e, null);
  assert.equal((db.prepare('SELECT count(*) n FROM events').get() as { n: number }).n, 6);
});

test('spooled events replay once; torn lines are parked', () => {
  const e = toEvent({ session_id: 'sp', cwd: repo, hook_event_name: 'Stop' }, 'Stop', 10);
  spoolEvent(e);
  spoolEvent(e);
  writeFileSync(spoolPath(), `${readFileSync(spoolPath(), 'utf8')}{"torn":\n`);
  assert.equal(drainSpool(db), 2);
  assert.equal(drainSpool(db), 0);
  assert.ok(!existsSync(spoolPath()));
  assert.ok(readFileSync(`${spoolPath()}.bad`, 'utf8').includes('"torn"'));
  assert.equal((db.prepare("SELECT count(*) n FROM events WHERE session_id = 'sp'").get() as { n: number }).n, 2);
});

// ZCode spreads its own camelCase event object into the hook input and adds the Claude Code
// snake_case names beside it, so tool input and output arrive twice. Both copies must be treated
// the same way, or dropped content survives in the other spelling.

test('ZCode camelCase duplicates are folded in, not stored twice', () => {
  const e = toEvent(
    {
      session_id: 's',
      cwd: repo,
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      toolName: 'Read',
      tool_input: { file_path: '/r/a.ts' },
      toolInput: { file_path: '/r/a.ts' },
      tool_response: 'const a = 1',
      toolResponse: 'const a = 1',
    },
    'PostToolUse',
  );
  assert.equal(e.tool_name, 'Read');
  assert.equal(e.payload.tool_response, 'const a = 1');
  assert.deepEqual(e.payload.tool_input, { file_path: '/r/a.ts' });
  for (const gone of ['toolInput', 'toolResponse', 'toolName']) assert.ok(!(gone in e.payload), `${gone} should be folded in`);
});

test('a secret file is dropped under either spelling, so the duplicate cannot leak it', () => {
  const e = toEvent(
    {
      session_id: 's',
      cwd: repo,
      hook_event_name: 'PostToolUse',
      toolName: 'Read',
      toolInput: { file_path: join(repo, '.env'), content: 'X=1' },
      toolResponse: 'AWS_SECRET_ACCESS_KEY=abcd1234',
    },
    'PostToolUse',
  );
  assert.equal(e.payload.tool_response, REDACTED);
  assert.equal((e.payload.tool_input as Record<string, unknown>).content, REDACTED);
  const stored = JSON.stringify(e.payload);
  assert.doesNotMatch(stored, /AWS_SECRET|abcd1234|toolInput|toolResponse|toolName/);
});

test('ZCode responseText becomes the assistant final message; transcriptPath is dropped', () => {
  const e = toEvent(
    {
      session_id: 's',
      cwd: repo,
      hook_event_name: 'Stop',
      responseText: 'All done: fixed the bug.',
      responsePreview: 'All done: fix…',
      stop_hook_active: false,
      transcriptPath: '/tmp/zcode-hook/transcript.jsonl',
      transcript_path: '/tmp/zcode-hook/transcript.jsonl',
    },
    'Stop',
  );
  assert.equal(e.payload.last_assistant_message, 'All done: fixed the bug.');
  assert.ok(!('responseText' in e.payload) && !('responsePreview' in e.payload));
  assert.ok(!('transcriptPath' in e.payload) && !('transcript_path' in e.payload));
});

test('ZCode session and tool fields match what the rest of amem reads', () => {
  // ZCode also sends agentName/toolCallId/mode/attachmentsSummary; they are kept as context.
  const e = toEvent(
    { session_id: 'z1', cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'do it', agentName: 'zcode', mode: 'yolo' },
    'UserPromptSubmit',
  );
  assert.equal(e.session_id, 'z1');
  assert.equal(e.payload.prompt, 'do it');
  assert.equal(e.payload.agentName, 'zcode');
  assert.equal(e.event, 'UserPromptSubmit');
});
