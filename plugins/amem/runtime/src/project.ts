import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export type RepoInfo = { project: string; branch: string | null };

// Works out the project (main repository name, shared by all its worktrees) and the
// checked-out branch by reading .git directly. No `git` subprocess: hooks must stay fast.
export function repoInfo(cwd: string): RepoInfo {
  let dir = resolve(cwd);
  for (;;) {
    const dotGit = join(dir, '.git');
    const kind = statKind(dotGit);
    if (kind === 'dir') return { project: basename(dir), branch: readBranch(dotGit) };
    if (kind === 'file') return fromGitFile(dir, dotGit);
    const parent = dirname(dir);
    if (parent === dir) return { project: basename(resolve(cwd)) || 'unknown', branch: null };
    dir = parent;
  }
}

function statKind(p: string): 'dir' | 'file' | null {
  try {
    const s = statSync(p);
    return s.isDirectory() ? 'dir' : s.isFile() ? 'file' : null;
  } catch {
    return null; // missing path is the normal "keep walking up" case
  }
}

// A worktree's .git is a file: "gitdir: /main/repo/.git/worktrees/<name>".
function fromGitFile(worktreeDir: string, gitFile: string): RepoInfo {
  const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitFile, 'utf8'));
  if (!m) return { project: basename(worktreeDir), branch: null };
  const raw = m[1]!.trim();
  const gitDir = isAbsolute(raw) ? raw : resolve(worktreeDir, raw);
  const marker = '/.git/worktrees/';
  const idx = gitDir.indexOf(marker);
  const project = idx >= 0 ? basename(gitDir.slice(0, idx)) : basename(worktreeDir);
  return { project, branch: readBranch(gitDir) };
}

function readBranch(gitDir: string): string | null {
  let head: string;
  try {
    head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
  } catch {
    return null;
  }
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  if (ref) return ref[1]!;
  return /^[0-9a-f]{40}$/.test(head) ? `detached@${head.slice(0, 9)}` : null;
}
