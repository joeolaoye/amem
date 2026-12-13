import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, dirname, delimiter } from 'node:path';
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

// A model name reaches the CLI as an argument, so anything that could be read as a flag is refused.
// The CLI is spawned without a shell, so this guards against option injection only.
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,80}$/;

function modelName(value: string): string {
  if (!MODEL_NAME.test(value)) throw new ObserverError('failed', `not a model name: ${value.slice(0, 60)}`);
  return value;
}

// Every argument passed to the CLI is an option value, so none may look like an option itself.
function argValue(value: string): string {
  if (!value || value.startsWith('-') || value.includes('\0')) throw new ObserverError('failed', 'unsafe CLI argument');
  return value;
}

// Only an absolute path to an existing file is accepted from the environment; anything else falls
// back to the usual locations. The command itself is always the literal "claude": a discovered
// path contributes only its directory to PATH, so no environment value reaches spawn's command.
function claudeDir(): string | null {
  const candidates = [process.env.AMEM_CLAUDE, join(homedir(), '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
  for (const c of candidates) if (c && isAbsolute(c) && existsSync(c)) return dirname(c);
  return null;
}

// Runs the model through the Claude Code CLI, which refreshes its own claude.ai login.
// (claude-mem read the stored OAuth token directly and broke when it expired.)
// The child loads no user/project settings, plugins, hooks, MCP servers or tools, and runs
// in an empty folder, so it cannot capture itself or touch any repository.
export function claudeCliObserver(opts: { model?: string; timeoutMs?: number } = {}): Observer {
  const model = modelName(opts.model ?? process.env.AMEM_MODEL ?? DEFAULT_MODEL);
  const timeoutMs = opts.timeoutMs ?? 240_000;
  return ({ system, prompt, schema }) =>
    new Promise((resolve, reject) => {
      const cwd = join(amemHome(), 'observer-cwd');
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const dir = claudeDir();
      const env: NodeJS.ProcessEnv = { ...process.env, AMEM_DISABLE: '1' };
      if (dir) env.PATH = `${dir}${delimiter}${env.PATH ?? ''}`;
      // Dynamic values are folded into their flags (`--flag=value`) and validated first, so no
      // element can be read as another option. The argument list stays inline so it is auditable.
      const child = spawn(
        'claude',
        [
          '-p',
          `--model=${argValue(model)}`,
          '--effort', 'low',
          '--tools', '',
          '--setting-sources', '',
          '--strict-mcp-config',
          '--settings', '{"disableAllHooks":true}',
          '--no-session-persistence',
          '--output-format', 'json',
          `--json-schema=${argValue(JSON.stringify(schema))}`,
          `--system-prompt=${argValue(system)}`,
        ],
        { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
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
