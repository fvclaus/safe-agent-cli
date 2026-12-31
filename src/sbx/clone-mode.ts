import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { type CommandResult, runCommand } from '../run-command.js';
import type { SymlinkCandidate } from './symlink-scan.js';

// Clone mode (`sbx-claude-code --clone --name X`, and claude-sbx's `clone` command, see
// da-sbx-extension.ts): sbx runs the agent on a private
// clone of the host repository instead of bind-mounting it. The clone lives on
// its own volume, mounted at the project's host path, and holds the committed
// HEAD only; the host checkout is mounted read-only at /run/sandbox/source.
// Untracked and ignored files therefore never reach the agent's folder:
// - the work folder's CLAUDE.local.md and .claude/settings.local.json (both
//   usually ignored) are copied in like symlink targets;
// - a symlink git does not track is not in the clone at all, so its content is
//   copied to the symlink's own path, which the copy fills by following
//   the link. A tracked symlink is in the clone and keeps pointing at
//   its target, which is copied to the target's path as in a plain launch —
//   copying the link's own path would turn it into a regular file there, a
//   change the agent could commit;
// - uncommitted host changes are listed in a warning, as are copied local
//   files git does not ignore (the agent could commit them in the clone).

/** The work folder's local files the clone lacks, those that exist. */
export function cloneLocalFiles(launchDir: string): string[] {
  return [join(launchDir, 'CLAUDE.local.md'), join(launchDir, '.claude', 'settings.local.json')].filter((p) =>
    existsSync(p),
  );
}

function git(root: string, args: string[], input?: string): Promise<CommandResult> {
  return runCommand(['git', ...args], { cwd: root, ...(input !== undefined && { input }) });
}

/** Absolute paths of every file git tracks in the repository rooted at `root`. */
export async function gitTrackedPaths(root: string): Promise<Set<string>> {
  const { exitCode, stdout } = await git(root, ['ls-files', '-z', '--full-name']);
  if (exitCode !== 0) throw new Error(`git ls-files failed in ${root}`);
  return new Set(
    stdout
      .split('\0')
      .filter((p) => p.length > 0)
      .map((p) => join(root, p)),
  );
}

/** The path a `--copy` switch names for an approved symlink: its target, or in clone mode an untracked link itself. */
export function symlinkCopyPath(candidate: SymlinkCandidate, tracked: Set<string> | undefined): string {
  return tracked !== undefined && !tracked.has(candidate.source) ? candidate.source : candidate.target;
}

/**
 * Paths (relative to `root`) with uncommitted changes: staged, modified,
 * deleted or untracked, ignored files left out.
 */
export async function uncommittedPaths(root: string): Promise<string[]> {
  const { exitCode, stdout } = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (exitCode !== 0) throw new Error(`git status failed in ${root}`);
  const entries = stdout.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? '';
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    // A rename or copy is followed by its source path, which is not a change of its own.
    if (entry[0] === 'R' || entry[0] === 'C') i++;
  }
  return paths;
}

/** The given absolute paths that git does not ignore in the repository rooted at `root`. */
export async function notIgnoredPaths(root: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const { exitCode, stdout } = await git(root, ['check-ignore', '-z', '--stdin'], paths.map((p) => relative(root, p)).join('\0'));
  // check-ignore exits 1 when none of the paths is ignored.
  if (exitCode !== 0 && exitCode !== 1) throw new Error(`git check-ignore failed in ${root}`);
  const ignored = new Set(
    stdout
      .split('\0')
      .filter((p) => p.length > 0)
      .map((p) => join(root, p)),
  );
  return paths.filter((p) => !ignored.has(p));
}
