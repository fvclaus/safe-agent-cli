import { existsSync } from 'node:fs';
import { readdir, readlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

// sbx only mounts the project dir into the sandbox. A symlink inside the
// project dir whose target lives outside it (e.g. `.env` -> a real secrets
// file under $HOME, or a path injected by direnv/1Password/chezmoi) dangles
// in the sandbox — the target simply isn't there. This module finds such
// symlinks so their targets can be copied in (see symlink-copies.ts for the
// approvals and the files to copy).
//
// A relative target is resolved against the directory holding the symlink
// first, then handled like an absolute one. That works because sbx mounts the
// project at its host path and the target is copied to its host path, so the
// relative hops land on the copy. sbx's clone mode mounts the clone at the
// project's host path too.
//
// Cost control: named directories (node_modules, .git, ...) are skipped
// outright by default (extendable via sbxSymlinkScanExcludeDirs), and if
// listing + recursing through the rest of one directory's entries takes
// longer than `warnMs`, the remaining entries in that directory are skipped
// (once, with a warning) rather than scanning an arbitrarily large subtree
// unconditionally. A target that does not exist on the host is an error: the
// project's own symlink is broken, and the sandbox could not fix that.

export const DEFAULT_SYMLINK_SCAN_EXCLUDE_DIRS = ['node_modules', '.git', 'dist', 'build', '.next', 'target', 'vendor'];
export const DEFAULT_SYMLINK_SCAN_WARN_MS = 300;

export interface SymlinkCandidate {
  /** Absolute host path of the symlink itself, inside the project dir. */
  source: string;
  /**
   * Absolute host path the symlink points at (immediate readlink() target).
   * Also the copy destination inside the sandbox, at the identical absolute
   * path — the copy holds the real content there regardless of how many
   * further symlink hops the host-side target itself involves.
   */
  target: string;
}

export interface SymlinkScanResult {
  candidates: SymlinkCandidate[];
  warnings: string[];
  errors: string[];
}

type SymlinkClassification =
  | { kind: 'inside-project' }
  | { kind: 'dangling' }
  | { kind: 'candidate'; target: string };

/** Pure classification of an absolute target, no I/O — testable without touching a real filesystem. */
export function classifySymlinkTarget(
  absoluteTarget: string,
  projectRoot: string,
  targetExistsOnHost: boolean,
): SymlinkClassification {
  if (absoluteTarget === projectRoot || absoluteTarget.startsWith(projectRoot + sep)) {
    return { kind: 'inside-project' };
  }
  if (!targetExistsOnHost) {
    return { kind: 'dangling' };
  }
  return { kind: 'candidate', target: absoluteTarget };
}

export async function scanForExternalSymlinks(
  projectRoot: string,
  options: { excludeDirs?: string[]; warnMs?: number } = {},
): Promise<SymlinkScanResult> {
  const excludeDirs = new Set([...DEFAULT_SYMLINK_SCAN_EXCLUDE_DIRS, ...(options.excludeDirs ?? [])]);
  const warnMs = options.warnMs ?? DEFAULT_SYMLINK_SCAN_WARN_MS;
  const result: SymlinkScanResult = { candidates: [], warnings: [], errors: [] };

  async function walk(dir: string): Promise<void> {
    const start = performance.now();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable dir — nothing we can do
    }
    for (const entry of entries) {
      if (excludeDirs.has(entry.name)) continue;
      if (performance.now() - start > warnMs) {
        result.warnings.push(
          `scanning ${dir} for symlinks took longer than ${warnMs}ms — skipping the rest of this folder`,
        );
        return;
      }
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let rawTarget: string;
        try {
          rawTarget = await readlink(full);
        } catch {
          continue;
        }
        const absoluteTarget = isAbsolute(rawTarget) ? rawTarget : resolve(dirname(full), rawTarget);
        const classification = classifySymlinkTarget(absoluteTarget, projectRoot, existsSync(absoluteTarget));
        switch (classification.kind) {
          case 'inside-project':
            break; // already visible to the sandbox, nothing to do
          case 'dangling':
            result.errors.push(`${full} -> ${rawTarget}: target does not exist on the host`);
            break;
          case 'candidate':
            result.candidates.push({ source: full, target: classification.target });
            break;
        }
      } else if (entry.isDirectory()) {
        await walk(full);
      }
    }
  }

  await walk(projectRoot);
  return result;
}
