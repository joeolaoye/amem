# amem

Persistent memory for Claude Code sessions and agents, replacing claude-mem.
Local only: one SQLite file at `~/.amem/amem.db` (override with `AMEM_HOME`). No daemon, no dependencies.
Needs Node 24 or newer (built-in `node:sqlite` and TypeScript); `bin/amem` finds it, or set `AMEM_NODE`.

## Status

| Phase | Scope | State |
|---|---|---|
| 0 | Capture hooks, secret stripping, SessionStart context, claude-mem import | Live (SessionStart runs `--no-context` while claude-mem injects) |
| 1 | Processor: events → observations and summaries | Live: Stop/SessionEnd trigger + launchd `com.amem.process` every 15 min |
| 2 | MCP recall: `search`, `timeline`, `get_observations`, `save_memory`, `work_state_*` | Live (user-scope MCP server `amem`) |
| 3 | Side-by-side week, then disable claude-mem | Week running 2026-12-08 → 12-15; `amem compare` daily; cutover steps in `docs/CUTOVER.md` (not run) |
| 4 | Harness awareness for subagents | Partly in 0 (live sessions in context) |

## Commands

```
bin/amem hook <Event>                  # called by Claude Code hooks; reads the hook JSON on stdin, always exits 0
bin/amem context [--project P | --cwd DIR]   # print what SessionStart would inject
bin/amem process [--force] [--limit N] # compress finished requests into observations + summaries
bin/amem compare [--samples N]          # side-by-side report against claude-mem (read-only)
bin/amem sync-work-state               # copy claude-mem work-state written since the import (cutover step)
bin/amem viewer [--port N]             # read-only web view at http://127.0.0.1:37702 (launchd keeps it running)
bin/amem mcp                           # stdio MCP server (registered with: claude mcp add -s user amem -- <repo>/bin/amem mcp)
bin/amem install-launchd               # write ~/Library/LaunchAgents/com.amem.process.plist (15-min catch-up)
bin/amem uninstall-launchd
bin/amem import-claude-mem [--db PATH] # copy claude-mem memory in, keeping ids; refuses once amem has its own rows
bin/amem stats
```

`plugin/hooks.json` holds the hook registrations for Phase 3.

## How capture works

1. A hook builds the event: drops content from secret files (`.env*`, keys) and secret-printing commands
   (`printenv`, `doppler secrets`, …), strips token patterns (`src/redact.ts`), cuts strings over 8,000 chars.
2. It writes the event and updates the `sessions` row (project, branch, last prompt) in one transaction.
3. If the database cannot be written, the event goes to `spool.jsonl` and the next hook replays it.
   Errors go to `hook-errors.log` and show in the next SessionStart context.

Projects are the main repository's folder name, so worktrees share memory with their repo.

## How processing works

1. The Stop and SessionEnd hooks start `amem process` in the background (skipped when `AMEM_DISABLE` is set).
2. Unprocessed events are split into requests: each starts at a user prompt and ends at Stop/SessionEnd,
   or after 30 minutes idle. Requests still in progress are left alone.
3. Each request's log (prompt, tool calls clipped to ~1–2k chars, final message) goes to `claude -p` on
   `claude-haiku-5-5` with a JSON schema. The CLI refreshes its own claude.ai login (claude-mem broke by
   reading the stored token directly). The child loads no settings, hooks, MCP servers or tools, runs in
   an empty folder, and has `AMEM_DISABLE=1`, so it never captures itself. Override the model with `AMEM_MODEL`.
4. Model output is redacted again, then observations, the summary and the "processed" marks are written in
   one transaction. Requests over 60k chars are sent in parts.
5. One run at a time (`process.lock`, taken over from a dead or 20-minute-old holder). On failure the events
   stay unprocessed and the run backs off 1, 2, 4 … 30 minutes (`--force` skips the wait); the failure shows
   in the next SessionStart context.

Each request costs one Haiku call on the claude.ai subscription (about 10–15 s, in the background).

## Recall (MCP tools)

| Tool | What it does |
|---|---|
| `search` | FTS5 over observations and request summaries; all projects unless `project` is given; filters `type`, `since`, `kind`. All words first, any word if nothing matches. Returns index lines with ids. |
| `timeline` | Records just before and after an anchor (`123` or `S45`, or the best match for `query`) in the same project. |
| `get_observations` | Full records for up to 30 ids (`123` observation, `S45` summary). |
| `save_memory` | Saves a note as an observation (`source = 'manual'`), secrets stripped. |
| `work_state_read` / `work_state_write` | The append-only to-do / state lists shown at session start; same folding rules as claude-mem. |

Writes default to the project of the folder Claude Code was started in. The repo lives outside `~/Documents`
because launchd jobs cannot read it there.

## Viewer

`http://127.0.0.1:37702` (launchd job `com.amem.viewer`, log `~/.amem/viewer.log`; `AMEM_VIEWER_PORT` to change).
Timeline of observations, request summaries and prompts (newest first, grouped by day, live every 5 s, search
and project/type/date filters, click a row for details), Sessions (what each Claude Code session is doing), and
Work (work-state lists). Health chips show processor failures, a stuck backlog and capture errors.

Read-only and local: listens on 127.0.0.1, answers GET only, rejects other Host headers (DNS rebinding), sends a
strict Content-Security-Policy, and renders stored text with `textContent` only.

## Tests

```
npm test                 # node:test, no install needed
npm run typecheck        # needs tsc and @types/node available
```

## License

MIT. See [LICENSE](LICENSE).
