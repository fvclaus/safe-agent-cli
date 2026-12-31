import { existsSync } from 'node:fs';
import { realpathOrSelf } from '../paths.js';
import { runCommand } from '../run-command.js';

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
export async function git(cwd: string, args: string[]): Promise<GitResult> {
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, GIT_COMMON_DIR: _common, ...env } = process.env;
  const { exitCode, stdout, stderr } = await runCommand(['git', ...args], { cwd, env });
  return { ok: exitCode === 0, stdout, reason: stderr.trim() || `git ${args[0]} exited with status ${exitCode}` };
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
export async function listWorktrees(cwd: string): Promise<Worktrees | undefined> {
  const [toplevel, list] = await Promise.all([
    git(cwd, ['rev-parse', '--show-toplevel']),
    git(cwd, ['worktree', 'list', '--porcelain', '-z']),
  ]);
  if (!toplevel.ok || !list.ok) return undefined;
  const [main, ...linked] = parseWorktreeList(list.stdout);
  if (main === undefined) return undefined;
  return { own: realpathOrSelf(toplevel.stdout.replace(/\n$/, '')), main, linked };
}
