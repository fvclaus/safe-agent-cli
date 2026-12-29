import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpathOrSelf } from '../paths.js';

export interface Worktree {
  /** With symlinks resolved, when the folder exists. */
  path: string;
  /** The checked-out commit; undefined for a bare repository. */
  head: string | undefined;
  /** The checked-out branch without `refs/heads/`; undefined on a detached HEAD. */
  branch: string | undefined;
  /** The reason given to `git worktree lock`, '' without one; undefined when not locked. */
  locked: string | undefined;
  /** Its folder no longer exists: only git's record of it is left. */
  missing: boolean;
}

export interface Worktrees {
  /** The worktree `cwd` is in. */
  own: string;
  main: Worktree;
  linked: Worktree[];
}

export interface GitResult {
  ok: boolean;
  stdout: string;
  /** Why it failed, for a message. */
  reason: string;
}

/**
 * Runs git for the repository `cwd` lies in. Variables like GIT_DIR, which point git at one repository whatever
 * the folder, are dropped: a worktree asked for its status would answer with another one's.
 */
export function git(cwd: string, args: string[]): GitResult {
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, GIT_COMMON_DIR: _common, ...env } = process.env;
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    reason: result.error?.message ?? (result.stderr.trim() || `git ${args[0]} exited with status ${result.status}`),
  };
}

/** Parses `git worktree list --porcelain -z`: NUL-terminated lines, an empty one after each worktree. */
export function parseWorktreeList(porcelain: string): Worktree[] {
  return porcelain
    .split('\0\0')
    .filter((block) => block !== '')
    .map((block) => {
      const fields = new Map(
        block.split('\0').map((line) => {
          const space = line.indexOf(' ');
          return space === -1 ? [line, ''] : [line.slice(0, space), line.slice(space + 1)];
        }),
      );
      const path = fields.get('worktree') ?? '';
      return {
        path: realpathOrSelf(path),
        head: fields.get('HEAD'),
        branch: fields.get('branch')?.replace(/^refs\/heads\//, ''),
        locked: fields.get('locked'),
        missing: !existsSync(path),
      };
    });
}

/** The worktrees of `cwd`'s git repository, or undefined outside one. */
export function listWorktrees(cwd: string): Worktrees | undefined {
  const toplevel = git(cwd, ['rev-parse', '--show-toplevel']);
  const list = git(cwd, ['worktree', 'list', '--porcelain', '-z']);
  if (!toplevel.ok || !list.ok) return undefined;
  const [main, ...linked] = parseWorktreeList(list.stdout);
  if (main === undefined) return undefined;
  return { own: realpathOrSelf(toplevel.stdout.replace(/\n$/, '')), main, linked };
}
