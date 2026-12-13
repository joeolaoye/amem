#!/usr/bin/env node
// Copies the runtime ZCode's installed plugin needs into plugins/amem/runtime.
//
// ZCode copies a plugin out of its marketplace into a cache directory, so the installed copy
// cannot reach back into this checkout. The plugin therefore carries its own copy of bin/, src/
// and viewer/. Edit the real files; run this to refresh the copy.
//
//   node scripts/build-zcode-plugin.mjs
//
// `npm test` fails when the copy is out of date (see test/plugin.test.ts).

import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const plugin = join(root, 'plugins', 'amem');
const runtime = join(plugin, 'runtime');
const INCLUDE = ['bin', 'src', 'viewer'];
const FILES = ['package.json'];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.isFile() && !entry.name.endsWith('.test.ts')) {
      // The viewer and runtime are shipped as they are; there is nothing to strip.
      out.push(path);
    }
  }
  return out;
}

// A digest of the files the plugin ships, so an out-of-date copy is detectable and tests stay cheap.
export function runtimeDigest(from) {
  const hash = createHash('sha256');
  const files = INCLUDE.flatMap((d) => (existsSync(join(from, d)) ? walk(join(from, d)) : [])).map((p) => relative(from, p)).sort();
  for (const file of [...files, ...FILES.filter((f) => existsSync(join(from, f)))]) {
    hash.update(file).update('\0').update(readFileSync(join(from, file))).update('\0');
  }
  return hash.digest('hex');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  rmSync(runtime, { recursive: true, force: true });
  mkdirSync(runtime, { recursive: true });
  for (const dir of INCLUDE) cpSync(join(root, dir), join(runtime, dir), { recursive: true, filter: (p) => !p.endsWith('.test.ts') });
  for (const file of FILES) cpSync(join(root, file), join(runtime, file));
  writeFileSync(join(runtime, 'DIGEST'), `${runtimeDigest(root)}\n`);
  const n = walk(runtime).length;
  process.stdout.write(`wrote ${relative(root, runtime)} (${n} files)\n`);
}
