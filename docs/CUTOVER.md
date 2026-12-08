# Phase 3: side-by-side week and claude-mem cutover

Side-by-side started **2026-12-08**. Cutover review is due **2026-12-15**. Nothing below has been run;
each step needs the owner's go-ahead on the day.

## During the week

Both systems run. claude-mem still injects the SessionStart timeline and owns the work-state tools its
instructions name; amem captures, processes and answers through `mcp__amem__*`.

Check daily (takes seconds, reads claude-mem read-only):

```
~/Code/amem/bin/amem compare              # counts per day, session coverage, processor health
~/Code/amem/bin/amem compare --samples 3  # plus side-by-side titles for the latest shared sessions
```

What good looks like:
- `captured by amem but memory only in claude-mem` stays 0. Sessions mid-request are listed separately
  ("request still in progress"): claude-mem writes during a request, amem when it ends.
- No `processor FAILING` line, and the unprocessed backlog drains (oldest event under ~30 min when idle).
- Sampled amem titles carry the same key facts as claude-mem's (amem writes fewer, broader observations).
- Recall: in a new session, ask about something from the past week and check `mcp__amem__search` finds it.

## Go / no-go on 2026-12-15

Go if, for the week: no unexplained coverage gaps, the processor never stayed failing for more than an
hour, and recall answered the questions it was tried on. Otherwise fix and extend the week.

## Cutover steps

1. Final check: `~/Code/amem/bin/amem compare`. Wait until no request is in progress if possible.
2. Copy the week's claude-mem work-state into amem (idempotent, secrets stripped):
   `~/Code/amem/bin/amem sync-work-state`, then `compare` should show 0 entries not yet in amem.
3. Turn claude-mem off: `claude plugin disable claude-mem@thedotmack`.
   Stop its worker: `pkill -f 'claude-mem/.*/worker-service.cjs --daemon'` (its Chroma child exits with it;
   check with `pgrep -fl 'worker-service|chromadb'`).
4. Let amem inject context: in `~/.claude/settings.json`, change the SessionStart hook command
   `... hook SessionStart --no-context` to `... hook SessionStart` (back up the file first).
5. Archive, never delete: `mv ~/.claude-mem ~/.claude-mem.archive-$(date +%Y%m%d)`.
   (1.7 GB on 2026-12-08: 530 MB SQLite plus Chroma vectors, logs, media, deliverables.)
6. Restart open Claude Code sessions. Verify in a new one:
   - the SessionStart context starts with `# amem memory for <project>` and no claude-mem timeline appears;
   - `mcp__amem__search` and `mcp__amem__work_state_read` work, and no `mcp__plugin_claude-mem_*` tools are listed;
   - `~/Code/amem/bin/amem stats` keeps growing after the session's first request.

## Rollback

1. `mv ~/.claude-mem.archive-YYYYMMDD ~/.claude-mem`
2. `claude plugin enable claude-mem@thedotmack`
3. Put `--no-context` back on amem's SessionStart hook.

amem keeps running either way; its data in `~/.amem` is not touched by cutover or rollback.

## Not carried over

- claude-mem observations and summaries written during the week: amem made its own for the same requests,
  so importing both would duplicate memory (and claude-mem's new ids overlap amem's).
- Notes saved with claude-mem's `save_memory` during the week. Save them again with `mcp__amem__save_memory`
  if needed, or find them in the archived database.
- claude-mem's Chroma vectors, deliverables bucket and media captures stay in the archive.
