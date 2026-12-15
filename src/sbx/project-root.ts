import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * The folder an sbx launch from `cwd` mounts as the project: the nearest
 * ancestor (or `cwd` itself) holding a `.git` entry — a directory, or a file in
 * a linked worktree — and `cwd` itself outside a git repository. That is the
 * folder generic sbx scripts such as claude-generic mount at its host path,
 * so it is what the symlink scan covers and what its approvals belong to.
 */
export function sbxProjectRoot(cwd: string = process.cwd()): string {
  const start = resolve(cwd);
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return start;
  }
}
