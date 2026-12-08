import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { amemHome } from './db.ts';

export type ObserverRequest = { system: string; prompt: string; schema: object };
export type Observer = (req: ObserverRequest) => Promise<unknown>;

export class ObserverError extends Error {
  readonly kind: 'auth' | 'unavailable' | 'bad_output' | 'failed';
  constructor(kind: ObserverError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

export const DEFAULT_MODEL = 'claude-haiku-5-5';

function findClaude(): string {
  const candidates = [process.env.AMEM_CLAUDE, join(homedir(), '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
  for (const c of candidates) if (c && existsSync(c)) return c;
  return 'claude'; // fall back to PATH; spawn reports ENOENT clearly if it is missing
}

// Runs the model through the Claude Code CLI, which refreshes its own claude.ai login.
// (claude-mem read the stored OAuth token directly and broke when it expired.)
// The child loads no user/project settings, plugins, hooks, MCP servers or tools, and runs
// in an empty folder, so it cannot capture itself or touch any repository.
export function claudeCliObserver(opts: { model?: string; timeoutMs?: number } = {}): Observer {
  const model = opts.model ?? process.env.AMEM_MODEL ?? DEFAULT_MODEL;
  const timeoutMs = opts.timeoutMs ?? 240_000;
  return ({ system, prompt, schema }) =>
    new Promise((resolve, reject) => {
      const cwd = join(amemHome(), 'observer-cwd');
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const args = [
        '-p',
        '--model', model,
        '--effort', 'low',
        '--tools', '',
        '--setting-sources', '',
        '--strict-mcp-config',
        '--settings', '{"disableAllHooks":true}',
        '--no-session-persistence',
        '--output-format', 'json',
        '--json-schema', JSON.stringify(schema),
        '--system-prompt', system,
      ];
      const child = spawn(findClaude(), args, { cwd, env: { ...process.env, AMEM_DISABLE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new ObserverError('unavailable', `claude CLI timed out after ${timeoutMs / 1000}s`));
      }, timeoutMs);
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new ObserverError('unavailable', `could not start claude CLI: ${e.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        let parsed: { is_error?: boolean; result?: string; structured_output?: unknown; api_error_status?: number | null } | undefined;
        try {
          parsed = JSON.parse(out) as typeof parsed;
        } catch {
          parsed = undefined;
        }
        const detail = (parsed?.result ?? err ?? out).toString().trim().slice(0, 300);
        if (!parsed || code !== 0 || parsed.is_error) {
          const authish = /login|log in|auth|credential|api key|401|403/i.test(detail) || parsed?.api_error_status === 401;
          reject(new ObserverError(authish ? 'auth' : 'failed', `claude CLI ${code !== 0 ? `exit ${code}` : 'error'}: ${detail || 'no output'}`));
          return;
        }
        if (parsed.structured_output === undefined || parsed.structured_output === null) {
          reject(new ObserverError('bad_output', `claude CLI returned no structured output: ${detail}`));
          return;
        }
        resolve(parsed.structured_output);
      });
      child.stdin.end(prompt);
    });
}
