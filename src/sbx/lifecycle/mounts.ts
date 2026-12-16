import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The global Claude config folders shared read-only into every sandbox (and linked into its ~/.claude). */
export const CLAUDE_SHARED_DIRS = ['agents', 'commands', 'rules', 'hooks', 'output-styles', 'workflows'] as const;

export interface MountPlan {
  mounts: string[];
  warnings: string[];
}

/** A symlink's target as an absolute path, resolved against the symlink's own folder, without requiring it to exist. */
export function resolveSymlinkTarget(link: string, target: string): string {
  return resolve(dirname(link), target);
}

/**
 * A shared folder is mounted as it is, but a symlink directly inside it (e.g.
 * ~/.claude/hooks/notify.sh -> ~/shared-work/claude/hooks/notify.sh) does not
 * pull its target along. The target's parent folder is therefore mounted
 * read-only too, once per parent, so every link into the same folder is
 * covered by one mount.
 */
export function symlinkTargetMounts(home: string, dirs: readonly string[] = CLAUDE_SHARED_DIRS): MountPlan {
  const seen = new Set<string>();
  const mounts: string[] = [];
  const warnings: string[] = [];
  for (const d of dirs) {
    const dir = join(home, '.claude', d);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const link = join(dir, name);
      try {
        if (!lstatSync(link).isSymbolicLink()) continue;
      } catch {
        continue;
      }
      const target = readlinkSync(link);
      const parent = dirname(resolveSymlinkTarget(link, target));
      if (seen.has(parent)) continue;
      seen.add(parent);
      if (existsSync(parent) && statSync(parent).isDirectory()) {
        mounts.push(`${parent}:ro`);
      } else {
        warnings.push(`${link} -> ${target}: ${parent} does not exist on the host, so the link stays dangling in the sandbox`);
      }
    }
  }
  return { mounts, warnings };
}

/**
 * The workspace list `sbx create` is given, in order: the single source that
 * both creating a sandbox and the stale check use. Missing shared folders are
 * created on the host, since sbx refuses a workspace that does not exist.
 */
export function desiredMounts(projectRoot: string, home: string): MountPlan {
  const mounts = [projectRoot];
  const warnings: string[] = [];
  for (const d of CLAUDE_SHARED_DIRS) {
    const path = join(home, '.claude', d);
    let isLink = false;
    try {
      isLink = lstatSync(path).isSymbolicLink();
    } catch {
      isLink = false;
    }
    if (isLink && !existsSync(path)) {
      warnings.push(`${path} is a symlink to a missing target; it is not shared into the sandbox`);
      continue;
    }
    mkdirSync(path, { recursive: true });
    mounts.push(`${path}:ro`);
  }
  const extra = symlinkTargetMounts(home);
  mounts.push(...extra.mounts);
  warnings.push(...extra.warnings);
  return { mounts, warnings };
}
