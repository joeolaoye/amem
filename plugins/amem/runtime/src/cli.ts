import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { amemHome, dbPath, openDb, setMeta, type Db } from './db.ts';
import { drainSpool, spoolEvent, toEvent, writeEvent, type HookInput } from './capture.ts';
import { buildContext } from './context.ts';
import { pendingBriefs, refreshBriefs } from './brief.ts';
import { listProjectsIndex, projectBriefText, projectHistoryText } from './recall.ts';
import { repoInfo } from './project.ts';
import { defaultClaudeMemDb, importClaudeMem } from './import-claude-mem.ts';
import { processEvents } from './processor.ts';
import { claudeCliObserver } from './observer.ts';
import { serve } from './mcp.ts';
import { compare, renderCompare, syncWorkState } from './compare.ts';
import { createViewer, DEFAULT_VIEWER_PORT } from './viewer.ts';

const CONTEXT_SOURCES = new Set(['startup', 'clear', 'compact']);
const PROCESS_TRIGGERS = new Set(['Stop', 'SessionEnd']);
const LAUNCHD_LABEL = 'com.amem.process';

// Starts the processor in the background so the hook returns at once. The processor's own lock
// makes overlapping triggers harmless.
function triggerProcessor(): void {
  if (process.env.AMEM_DISABLE) return;
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), 'process'], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
}

// Background jobs: the 15-minute processor catch-up, and the always-on viewer (restarted if it exits).
const JOBS = {
  process: { label: LAUNCHD_LABEL, args: ['process'], extra: '<key>StartInterval</key><integer>900</integer>', log: 'process.log' },
  viewer: { label: 'com.amem.viewer', args: ['viewer'], extra: '<key>KeepAlive</key><true/>', log: 'viewer.log' },
} as const;

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function launchdPlistPath(label: string): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
}

function launchdPlist(job: (typeof JOBS)[keyof typeof JOBS]): string {
  const launcher = join(dirname(dirname(fileURLToPath(import.meta.url))), 'bin', 'amem');
  const path = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
  const args = [launcher, ...job.args].map((x) => `<string>${xml(x)}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${job.label}</string>
  <key>ProgramArguments</key><array>${args}</array>
  ${job.extra}
  <key>RunAtLoad</key><true/>
  <key>LowPriorityIO</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict>
  <key>StandardOutPath</key><string>${xml(join(amemHome(), job.log))}</string>
  <key>StandardErrorPath</key><string>${xml(join(amemHome(), job.log))}</string>
</dict>
</plist>
`;
}

function logHookError(err: unknown, db: Db | null): void {
  const message = err instanceof Error ? err.message : String(err);
  try {
    mkdirSync(amemHome(), { recursive: true, mode: 0o700 });
    appendFileSync(join(amemHome(), 'hook-errors.log'), `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
    if (db) setMeta(db, 'last_hook_error', { message, at: Date.now() });
  } catch (logErr) {
    process.stderr.write(`amem: could not record hook error (${message}): ${String(logErr)}\n`);
  }
}

// Hooks must never break the session: every failure is recorded and the hook exits 0.
// injectContext=false: record SessionStart only (used while claude-mem still injects its own timeline).
function runHook(eventName: string, injectContext: boolean): void {
  let db: Db | null = null;
  let input: HookInput;
  try {
    input = JSON.parse(readFileSync(0, 'utf8') || '{}') as HookInput;
  } catch (err) {
    logHookError(new Error(`${eventName}: unreadable hook input: ${String(err)}`), null);
    return;
  }

  let event;
  try {
    event = toEvent(input, eventName);
  } catch (err) {
    logHookError(new Error(`${eventName}: could not build event: ${err instanceof Error ? err.message : String(err)}`), null);
    return;
  }
  try {
    db = openDb();
    drainSpool(db);
    writeEvent(db, event);
  } catch (err) {
    logHookError(new Error(`${eventName}: ${err instanceof Error ? err.message : String(err)} (event spooled)`), db);
    try {
      spoolEvent(event);
    } catch (spoolErr) {
      logHookError(new Error(`${eventName}: spool write failed, event lost: ${String(spoolErr)}`), db);
    }
  }

  if (injectContext && event.event === 'SessionStart' && CONTEXT_SOURCES.has(String(input.source ?? 'startup')) && db) {
    try {
      const additionalContext = buildContext(db, { project: event.project, sessionId: event.session_id });
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }));
    } catch (err) {
      logHookError(new Error(`SessionStart context: ${err instanceof Error ? err.message : String(err)}`), db);
    }
  }
  db?.close();
  if (PROCESS_TRIGGERS.has(event.event)) {
    try {
      triggerProcessor();
    } catch (err) {
      logHookError(new Error(`${eventName}: could not start processor: ${String(err)}`), null);
    }
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case 'hook': {
      runHook(args[0] ?? 'unknown', !args.includes('--no-context'));
      return 0;
    }
    case 'context': {
      const db = openDb();
      const project = flag(args, '--project') ?? repoInfo(flag(args, '--cwd') ?? process.cwd()).project;
      process.stdout.write(`${buildContext(db, { project })}\n`);
      db.close();
      return 0;
    }
    case 'import-claude-mem': {
      const db = openDb();
      const result = importClaudeMem(db, flag(args, '--db') ?? defaultClaudeMemDb());
      db.close();
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    case 'compare': {
      const db = openDb();
      const since = flag(args, '--since');
      const sinceMs = since ? Date.parse(since) : undefined;
      if (since && Number.isNaN(sinceMs)) throw new Error(`--since must be a date, got ${since}`);
      const report = compare(db, flag(args, '--db') ?? defaultClaudeMemDb(), { since: sinceMs, samples: Number(flag(args, '--samples') ?? 0) });
      db.close();
      process.stdout.write(`${args.includes('--json') ? JSON.stringify(report, null, 2) : renderCompare(report)}\n`);
      return 0;
    }
    case 'sync-work-state': {
      const db = openDb();
      const n = syncWorkState(db, flag(args, '--db') ?? defaultClaudeMemDb());
      db.close();
      process.stdout.write(`copied ${n} work-state entries from claude-mem\n`);
      return 0;
    }
    case 'mcp': {
      serve(); // stays up until Claude Code closes stdin
      return 0;
    }
    case 'process': {
      const db = openDb();
      const limit = flag(args, '--limit');
      const result = await processEvents(db, {
        observer: claudeCliObserver(),
        force: args.includes('--force'),
        maxTurns: limit ? Number(limit) : undefined,
      });
      // Compression runs after the turn capture and never blocks it: a failing brief leaves the
      // current ones in use, and the records simply wait for the next run.
      const brief = await refreshBriefs(db, { observer: claudeCliObserver(), force: args.includes('--force') });
      db.close();
      process.stdout.write(`${new Date().toISOString()} ${JSON.stringify({ ...result, brief })}\n`);
      return result.status === 'failed' || brief.status === 'failed' ? 1 : 0;
    }
    case 'brief': {
      const db = openDb();
      if (args.includes('--pending')) {
        const pending = [...pendingBriefs(db).values()];
        db.close();
        process.stdout.write(`${JSON.stringify({ pending }, null, 2)}\n`);
        return 0;
      }
      const project = flag(args, '--project');
      if (args.includes('--show')) {
        process.stdout.write(`${project ? projectBriefText(db, project) : listProjectsIndex(db)}\n`);
        db.close();
        return 0;
      }
      if (args.includes('--history')) {
        if (!project) throw new Error('--history needs --project');
        process.stdout.write(`${projectHistoryText(db, project, Number(flag(args, '--limit') ?? 20))}\n`);
        db.close();
        return 0;
      }
      const result = await refreshBriefs(db, {
        observer: claudeCliObserver(),
        force: args.includes('--force'),
        project,
        chars: flag(args, '--chars') ? Number(flag(args, '--chars')) : undefined,
      });
      db.close();
      process.stdout.write(`${new Date().toISOString()} ${JSON.stringify(result)}\n`);
      return result.status === 'failed' ? 1 : 0;
    }
    case 'install-launchd': {
      mkdirSync(amemHome(), { recursive: true, mode: 0o700 });
      for (const job of Object.values(JOBS)) {
        const path = launchdPlistPath(job.label);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, launchdPlist(job), { mode: 0o644 });
        process.stdout.write(`wrote ${path}\n  load: launchctl bootstrap gui/$(id -u) ${path}\n`);
      }
      process.stdout.write(`\nFor ZCode, the plugin in plugin/ registers the same hooks and the MCP server;\ninstall it from the marketplace catalog in marketplace/ instead of these jobs.\n`);
      return 0;
    }
    case 'uninstall-launchd': {
      for (const job of Object.values(JOBS)) {
        const path = launchdPlistPath(job.label);
        if (existsSync(path)) unlinkSync(path);
        process.stdout.write(`removed ${path} (unload first: launchctl bootout gui/$(id -u)/${job.label})\n`);
      }
      return 0;
    }
    case 'viewer': {
      const port = Number(flag(args, '--port') ?? process.env.AMEM_VIEWER_PORT ?? DEFAULT_VIEWER_PORT);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad port ${port}`);
      const db = openDb();
      const server = createViewer(db, port);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve());
      });
      process.stdout.write(`${new Date().toISOString()} amem viewer on http://127.0.0.1:${port}\n`);
      return 0; // the open server keeps the process alive
    }
    case 'stats': {
      const db = openDb();
      const counts = Object.fromEntries(
        ['events', 'sessions', 'prompts', 'observations', 'summaries', 'work_state_entries', 'briefs'].map((t) => [
          t,
          (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n,
        ]),
      );
      const projects = (db.prepare('SELECT count(DISTINCT project) AS n FROM observations').get() as { n: number }).n;
      const pending = [...pendingBriefs(db).values()].reduce((n, p) => n + p.records, 0);
      process.stdout.write(`${JSON.stringify({ db: dbPath(), ...counts, projects, briefsPending: pending }, null, 2)}\n`);
      db.close();
      return 0;
    }
    default:
      process.stderr.write(
        'usage: amem hook <Event> [--no-context] | context [--project P | --cwd DIR] | process [--force] [--limit N]\n' +
          '       | brief [--force] [--project P] [--chars N] | brief --show [--project P] | brief --history --project P\n' +
          '       | brief --pending\n' +
          '       | compare [--since DATE] [--samples N] [--json] | sync-work-state [--db PATH]\n' +
          '       | viewer [--port N] | mcp | install-launchd | uninstall-launchd | import-claude-mem [--db PATH] | stats\n',
      );
      return cmd ? 1 : 0;
  }
}

// Everything amem creates (database, -wal/-shm, spool, logs) is readable by this user only.
process.umask(0o077);

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`amem: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
