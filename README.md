# amem

Persistent memory for coding sessions and agents, in one SQLite file per machine
(`~/.amem/amem.db`; override with `AMEM_HOME`). No daemon, no dependencies.
Needs Node 24 or newer (built-in `node:sqlite` and TypeScript); `bin/amem` finds it, or set `AMEM_NODE`.

Memory is organised **per project**: every session's findings, decisions and request summaries are
compressed into one brief per project, which is what a new session reads first. The records behind the
brief stay searchable, and a project-focused viewer shows the whole shape of a project's memory.

## Status

| Phase | Scope | State |
|---|---|---|
| 0 | Capture hooks, secret stripping, SessionStart context, claude-mem import | Live |
| 1 | Processor: events → observations and summaries | Live: Stop/SessionEnd trigger + launchd `com.amem.process` every 15 min |
| 2 | MCP recall: `search`, `timeline`, `get_observations`, `save_memory`, `work_state_*` | Live (user-scope MCP server `amem`) |
| 3 | Side-by-side week, then disable claude-mem | Week running 2026-12-08 → 12-15; `amem compare` daily; `docs/CUTOVER.md` (not run) |
| 4 | Harness awareness for subagents | Partly in 0 (live sessions in context) |
| 5 | Project memory: rolling per-project brief, project organisation, Projects tab, ZCode plugin | New in 0.2.0 |

## Commands

```
bin/amem hook <Event>                  # called by harness hooks; reads the hook JSON on stdin, always exits 0
bin/amem context [--project P | --cwd DIR]   # print what SessionStart would inject
bin/amem process [--force] [--limit N] # compress finished requests into observations + summaries, then refresh briefs
bin/amem brief [--force] [--project P] [--chars N]   # compress project memory into its brief now
bin/amem brief --show [--project P]    # print a brief (or the list of projects and their brief state)
bin/amem brief --history --project P [--limit N]    # print a project's sittings
bin/amem brief --pending               # projects with memory not yet in their brief
bin/amem viewer [--port N]             # read-only web view at http://127.0.0.1:37702
bin/amem mcp                           # stdio MCP server
bin/amem compare [--samples N]         # side-by-side report against claude-mem (read-only)
bin/amem sync-work-state               # copy claude-mem work-state written since the import (cutover step)
bin/amem install-launchd               # the 15-min processor catch-up and the always-on viewer
bin/amem uninstall-launchd
bin/amem import-claude-mem [--db PATH] # copy claude-mem memory in, keeping ids; refuses once amem has its own rows
bin/amem stats
```

## How capture works

1. A hook builds the event: drops content from secret files (`.env*`, keys) and secret-printing commands
   (`printenv`, `doppler secrets`, …), strips token patterns (`src/redact.ts`), cuts strings over 8,000 chars.
2. It writes the event and updates the `sessions` row (project, branch, last prompt) in one transaction.
3. If the database cannot be written, the event goes to `spool.jsonl` and the next hook replays it.
   Errors go to `hook-errors.log` and show in the next SessionStart context.

Projects are the main repository's folder name, so worktrees share memory with their repo.

Hooks arrive in two shapes and both are understood (`src/capture.ts`). Claude Code sends the snake_case
fields (`tool_input`, `tool_response`, `last_assistant_message`). ZCode spreads its own camelCase event
object into the same payload, so `toolInput`/`toolResponse` arrive as full duplicates; these are folded
into the snake_case field before any secret inspection, so redaction cannot be bypassed by using the
other spelling.

## How processing works

1. The Stop and SessionEnd hooks start `amem process` in the background (skipped when `AMEM_DISABLE` is set),
   and `install-launchd` runs it every 15 minutes as a catch-up.
2. Unprocessed events are split into requests: each starts at a user prompt and ends at Stop/SessionEnd,
   or after 30 minutes idle. Requests still in progress are left alone.
3. Each request's log (prompt, tool calls clipped to ~1–2k chars, final message) goes to `claude -p` on
   `claude-haiku-5-5` with a JSON schema. The CLI refreshes its own claude.ai login. The child loads no
   settings, hooks, MCP servers or tools, runs in an empty folder, and has `AMEM_DISABLE=1`, so it never
   captures itself. Override the model with `AMEM_MODEL`.
4. Model output is redacted again, then observations, the summary and the "processed" marks are written in
   one transaction. Requests over 60k chars are sent in parts.
5. One run at a time (`process.lock`, taken over from a dead or 20-minute-old holder). On failure the events
   stay unprocessed and the run backs off 1, 2, 4 … 30 minutes (`--force` skips the wait).
6. At the end of the same run, **briefs are refreshed** (next section). A failing brief never blocks
   processing and never blocks recall; it backs off on its own schedule.

Each request costs one Haiku call on the claude.ai subscription (about 10–15 s, in the background).

## Project memory

Memory from many sessions in one project would otherwise stay scattered as a long timeline, so each
project has a **brief**: what the project is, how it works, decisions with their reasons, gotchas,
conventions, open work, and recent activity, with dates. It is rebuilt incrementally:

```
current brief  +  records written since the brief  →  one model call  →  new brief
```

- **High-water marks.** A brief row stores `through_obs_id` / `through_sum_id`; records above them are
  "not in the brief yet". Nothing is lost if a refresh fails: the current brief stays in use and the
  records keep waiting.
- **First brief** (no brief yet) samples the whole history in three pools so nothing crowds out anything
  else: request summaries (40% of the input), decisions/gotchas/security notes (30%), then all other
  findings. Sampling keeps the newest work in detail and spreads the rest evenly across the history, so a
  project with thousands of records still yields a brief covering all of it.
- **Merging** sends the current brief plus only the records written since (summaries first, up to half the
  input). What does not fit stays pending for the next run (`amem brief --pending`).
- **When it runs.** After `amem process`, a project is refreshed when at least 12 new records have
  accumulated, or when its oldest new record is 6 hours old, so a project that went quiet mid-way is not
  left behind. At most 4 projects per run. `amem brief [--force] [--project P]` runs it by hand.
- **Cost.** One call per project per refresh, on the same subscription as processing. `AMEM_BRIEF=0` turns
  briefs off; memory, search and the viewer work regardless.
- **What survives.** Notes saved with `save_memory` are marked `[saved by the user]` in the compression
  input, and the prompt tells the model never to drop them. A brief is bounded to ~5,000 characters; older
  versions are kept (5 per project) for inspection, and every record behind a brief is still in its own
  table and still searchable.

A session therefore starts with a page about the project, then only what is newer than the brief, instead
of a slice of a timeline whose beginning has scrolled away.

## Recall (MCP tools)

| Tool | What it does |
|---|---|
| `list_projects` | Every project with memory: record counts, last activity, and whether its brief is current. |
| `project_brief` | One project's compressed memory: the page a newcomer should read first. |
| `project_history` | A project's sittings (one session on one day), newest first, each with its starting summary id. |
| `search` | FTS5 over observations and request summaries; all projects unless `project` is given; filters `type`, `since`, `kind`. All words first, any word if nothing matches. Returns index lines with ids. |
| `timeline` | Records just before and after an anchor (`123` or `S45`, or the best match for `query`) in the same project. |
| `get_observations` | Full records for up to 30 ids (`123` observation, `S45` summary). |
| `save_memory` | Saves a note as an observation (`source = 'manual'`), secrets stripped; it is carried into the brief. |
| `work_state_read` / `work_state_write` | The append-only to-do / state lists shown at session start; same folding rules as claude-mem. |

Writes default to the project of the folder the harness was started in.

## Viewer

`http://127.0.0.1:37702` (launchd job `com.amem.viewer`, log `~/.amem/viewer.log`; `AMEM_VIEWER_PORT` to change).

- **Projects** — the project-focused view. Pick a project to see its brief (as sections), its counts and
  checkout folders, and its **sittings**: one session on one day, newest first. Open a sitting to see its
  requests in order, each with its summary and the observations written for it; open an observation for
  its facts, files and concepts.
- **Timeline** — observations, request summaries and prompts (newest first, grouped by day, live every 5 s,
  search and project/type/date filters).
- **Sessions** — what each captured session is doing.
- **Work** — work-state lists.
- Health chips show processor failures, brief failures, a stuck backlog, and capture errors.

Sittings are derived from the memory tables (day → session → request), not from the `sessions` table, so
imported projects with no hook records open exactly like live ones. Imported sessions can span weeks, which
is why the day comes first.

Read-only and local: listens on 127.0.0.1, answers GET only, rejects other Host headers (DNS rebinding),
sends a strict Content-Security-Policy, and renders stored text with `textContent` only.

## ZCode

ZCode reads a plugin from its own copy, so the plugin ships a vendored runtime. It lives in `plugins/amem/`:

```
plugins/
  marketplace.json          local marketplace catalog (name: dev-amem-local)
  amem/
    .zcode-plugin/plugin.json
    hooks/hooks.json        SessionStart, UserPromptSubmit, PostToolUse, PostToolUseFailure, Stop
    hooks/amem.sh           launcher: runs runtime/bin/amem, invoked through sh
    .mcp.json               stdio MCP server named amem
    runtime/                generated copy of bin/, src/, viewer/, package.json
```

- **Hook events.** ZCode supports exactly seven (`SessionStart`, `UserPromptSubmit`, `PreToolUse`,
  `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `Stop`). There is no `SessionEnd`,
  `SubagentStop` or `PreCompact` hook, so a turn is closed by `Stop` and a session that dies without one is
  closed by the processor after 30 idle minutes. Matchers are regular expressions here, so the plugin omits
  them for tool events instead of using Claude Code's `"*"`.
- **Runtime copy.** Edit `src/`, `viewer/`, `bin/` at the repository root, then run
  `npm run plugin:build`; `npm test` fails while the copy is stale.
- **Installing.** In ZCode open **Plugin Marketplace → Add → Add Plugin Marketplace**, paste this
  checkout's `plugins/` directory, then install **amem** from **Personal**. The plugin is not installed
  automatically.
- **Memory is shared.** The plugin, the CLI and the viewer all use `~/.amem`, so memory captured through
  ZCode is the same memory `amem search` and the viewer show.
- **Requirements.** Node 24+ (the launcher finds it; `AMEM_NODE` to pin one) and the `claude` CLI for the
  compression step only. Without `claude`, capture, MCP tools and the viewer still work; nothing is
  compressed and no briefs are written, and the SessionStart health line says so.

Claude Code keeps using `plugin/hooks.json` plus a launchd job; the two can run side by side against the
same database.

## Tests

```
npm test                 # node:test, no install needed
npm run typecheck        # needs tsc and @types/node available
npm run plugin:build     # refresh plugins/amem/runtime after changing src/, viewer/ or bin/
```

## License

MIT. See [LICENSE](LICENSE).
