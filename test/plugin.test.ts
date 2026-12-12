import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeDigest } from '../scripts/build-zcode-plugin.mjs';

// ZCode loads a plugin from its own copy, so the manifest, the hook wiring and the vendored
// runtime have to agree with each other and with what the code expects.

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const plugin = join(root, 'plugins', 'amem');
const read = (p: string) => readFileSync(p, 'utf8');
const readJson = (p: string) => JSON.parse(read(p)) as Record<string, unknown>;

// The only events ZCode runs; anything else is silently ignored.
const ZCODE_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'Stop']);

test('the plugin manifest is valid and its name matches its directory', () => {
  const dir = plugin.split('/').pop();
  for (const name of ['.zcode-plugin', '.claude-plugin']) {
    const path = join(plugin, name, 'plugin.json');
    if (!existsSync(path)) continue;
    const manifest = readJson(path);
    assert.equal(manifest.name, dir);
    assert.match(String(manifest.name), /^[a-z0-9][a-z0-9._-]{0,127}$/);
    assert.match(String(manifest.version), /^\d+\.\d+\.\d+$/);
    assert.ok(manifest.description);
    // Declaring the conventional paths as well as shipping them registers them twice.
    assert.equal(manifest.hooks, undefined);
    assert.equal(manifest.mcpServers, undefined);
  }
  assert.ok(existsSync(join(plugin, '.zcode-plugin', 'plugin.json')), 'ZCode uses .zcode-plugin/plugin.json');
});

test('only ZCode hook events are registered, and no matcher relies on Claude Code globbing', () => {
  const hooks = readJson(join(plugin, 'hooks', 'hooks.json')) as { hooks: Record<string, { matcher?: string; hooks: { type: string; command?: string }[] }[]> };
  const events = Object.keys(hooks.hooks);
  assert.deepEqual([...events].sort(), ['PostToolUse', 'PostToolUseFailure', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  for (const event of events) assert.ok(ZCODE_EVENTS.has(event), `${event} is not a ZCode hook event`);

  for (const [event, groups] of Object.entries(hooks.hooks)) {
    for (const group of groups) {
      // ZCode treats the matcher as a case-sensitive regular expression; "*" is not a valid one
      // and would silently never match, so a catch-all must omit it.
      if (group.matcher !== undefined) assert.doesNotThrow(() => new RegExp(group.matcher!), `${event} matcher must be a valid regex`);
      assert.ok(group.hooks.length);
      for (const hook of group.hooks) {
        assert.equal(hook.type, 'command');
        assert.match(hook.command ?? '', /\$\{ZCODE_PLUGIN_ROOT\}\/hooks\/amem\.sh/);
        assert.match(hook.command ?? '', /hook (SessionStart|UserPromptSubmit|PostToolUse|PostToolUseFailure|Stop)$/);
      }
    }
  }
});

test('the launcher passes stdin through and needs no executable bit', () => {
  const launcher = read(join(plugin, 'hooks', 'amem.sh'));
  assert.match(launcher, /^#!\/bin\/sh/);
  assert.match(launcher, /exec sh "\$root\/runtime\/bin\/amem" "\$@"/);
  // Hooks are invoked as `sh <path>`, so the mode is irrelevant; the file must still be readable.
  assert.ok(statSync(join(plugin, 'hooks', 'amem.sh')).isFile());
});

test('the MCP config points at the vendored runtime and needs no template in command', () => {
  const mcp = readJson(join(plugin, '.mcp.json')) as { mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> };
  const server = mcp.mcpServers.amem!;
  assert.equal(server.command, '/bin/sh');
  assert.deepEqual(server.args, ['${ZCODE_PLUGIN_ROOT}/hooks/amem.sh', 'mcp']);
  // amem reads CLAUDE_PROJECT_DIR to default the project; ZCode sets ZCODE_PROJECT_DIR.
  assert.equal(server.env!.CLAUDE_PROJECT_DIR, '${ZCODE_PROJECT_DIR}');
});

test('the vendored runtime is in sync with the source', () => {
  const runtime = join(plugin, 'runtime');
  assert.ok(existsSync(join(runtime, 'DIGEST')), 'run: npm run plugin:build');
  assert.equal(read(join(runtime, 'DIGEST')).trim(), runtimeDigest(root), 'run: npm run plugin:build');
  assert.equal(read(join(runtime, 'DIGEST')).trim(), runtimeDigest(runtime));
  for (const path of ['bin/amem', 'src/cli.ts', 'src/brief.ts', 'src/projects.ts', 'viewer/index.html', 'viewer/app.js', 'viewer/app.css', 'package.json']) {
    assert.ok(existsSync(join(runtime, path)), `runtime is missing ${path}`);
  }
  assert.ok(!existsSync(join(runtime, 'src', 'cli.test.ts')));
});

test('the marketplace catalog names the plugin and points at it', () => {
  const market = readJson(join(root, 'plugins', 'marketplace.json')) as { name: string; plugins: { name: string; source: string; version: string }[] };
  assert.match(market.name, /^[a-z0-9][a-z0-9._-]*$/);
  const entry = market.plugins.find((p) => p.name === 'amem')!;
  assert.equal(entry.source, './amem');
  assert.ok(existsSync(join(root, 'plugins', entry.source, '.zcode-plugin', 'plugin.json')));
  assert.equal(entry.version, readJson(join(plugin, '.zcode-plugin', 'plugin.json')).version);
  assert.equal(entry.version, readJson(join(root, 'package.json')).version);
});

test('the Claude Code hooks file keeps the events Claude Code has and ZCode lacks', () => {
  // Both harnesses can be served from this checkout; only the ZCode plugin is limited to seven events.
  const hooks = readJson(join(root, 'plugin', 'hooks.json')) as { hooks: Record<string, unknown> };
  for (const event of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop', 'PreCompact', 'Stop', 'SessionEnd']) {
    assert.ok(event in hooks.hooks, `missing ${event}`);
  }
});
