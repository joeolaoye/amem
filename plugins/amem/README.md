# amem for ZCode

A ZCode plugin that gives every project a memory: each turn is captured, each session is compressed
into one brief per project, and that brief is handed back when the next session starts.

## What it adds

- **Hooks** (`hooks/hooks.json`): `SessionStart` injects the project brief, `UserPromptSubmit`,
  `PostToolUse`, `PostToolUseFailure` and `Stop` capture the session. After a turn ends, the processor
  compresses what it captured and refreshes the brief in the background.
- **MCP server** (`.mcp.json`): `list_projects`, `project_brief`, `project_history`, plus `search`,
  `timeline`, `get_observations`, `save_memory`, `work_state_read`, `work_state_write`.
- **Local viewer**: not part of the plugin. Run `amem viewer` from the checkout (or install the
  launchd job) and open http://127.0.0.1:37702; the Projects tab is the project-focused view.

ZCode supports exactly seven hook events, so there is no `SessionEnd`, `SubagentStop` or `PreCompact`
hook here. A turn is closed by `Stop`, and a session that ends without one is closed after 30 idle
minutes by the processor.

## Runtime

`runtime/` is a copy of `bin/`, `src/`, `viewer/` and `package.json` from the repository root, because
ZCode installs a plugin by copying it out of its marketplace. It is generated; do not edit it here:

```sh
node scripts/build-zcode-plugin.mjs
```

`npm test` fails when the copy is stale.

Everything amem stores lives in `~/.amem` and is shared by the plugin, the CLI and the viewer, so
memory captured through ZCode is the same memory `amem search` and the viewer read.

## Requirements

- Node 24 or newer (built-in `node:sqlite` and TypeScript). The bundled launcher finds one; set
  `AMEM_NODE` to point at a specific binary.
- The `claude` CLI, for the compression step only. Capture, MCP tools and the viewer work without
  it; nothing is compressed (and no briefs are written) until it is available.

## Installing

Add the marketplace directory `plugins/` (this plugin's parent) in ZCode's Plugin Marketplace, then
install **amem**. See the repository README for the exact steps.
