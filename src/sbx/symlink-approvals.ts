import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadLocalState, removeLocalStateKeys, writeLocalStateKey } from '../local-state.js';

// Copying a symlink's target into the sandbox (see symlink-copies.ts)
// deliberately punches a hole in sbx's filesystem isolation — the sandbox
// gets a real host file from outside the project dir. That's opt-in: the
// user is asked once per (project, symlink source, resolved target) triple,
// and the approval is remembered so they aren't re-asked on every launch.
// Keying on the target too (not just the source path) means a rotated or
// redirected symlink — a materially different exposure — always re-prompts
// rather than silently inheriting an old approval.
//
// Approvals belong to the project, not to a sandbox: the project's symlinks
// decide what is exposed, and every sandbox of the project (plain or
// `--clone`) mounts the same project dir.
//
// Approvals are machine-local state, kept under one key of the local state
// file (see local-state.ts).

export const SYMLINK_APPROVALS_KEY = 'sbxProjectSymlinkApprovals';

/** Approvals keyed by sandbox name, no longer read: dropped without carrying them over. */
const OBSOLETE_SYMLINK_APPROVALS_KEYS = ['sbxSymlinkApprovals'];

export interface SymlinkApprovalStore {
  /** The local state file holding the approvals. */
  path: string;
  /** projectRoot -> symlink source path -> approved resolved target path. */
  data: Record<string, Record<string, string>>;
}

export interface LoadedSymlinkApprovals {
  store: SymlinkApprovalStore;
  /** Set when the local state file was malformed and moved aside. */
  warning?: string;
}

/**
 * Drops approvals of earlier versions without carrying them over: the
 * separate approvals file used before approvals moved into the local state
 * file, and the state key that kept them per sandbox name.
 */
function removeObsoleteSymlinkApprovals(statePath: string): string | undefined {
  rmSync(join(dirname(statePath), 'sbx-symlink-approvals.json'), { force: true });
  return removeLocalStateKeys(statePath, OBSOLETE_SYMLINK_APPROVALS_KEYS);
}

export function loadSymlinkApprovals(statePath: string): LoadedSymlinkApprovals {
  const removalWarning = removeObsoleteSymlinkApprovals(statePath);
  const { state, warning: loadWarning } = loadLocalState(statePath);
  const warning = removalWarning ?? loadWarning;
  const raw = state[SYMLINK_APPROVALS_KEY];
  const data = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, Record<string, string>>
    : {};
  return { store: { path: statePath, data }, ...(warning !== undefined && { warning }) };
}

export function isSymlinkApproved(
  store: SymlinkApprovalStore,
  projectRoot: string,
  source: string,
  target: string,
): boolean {
  return store.data[projectRoot]?.[source] === target;
}

export function recordSymlinkApproval(
  store: SymlinkApprovalStore,
  projectRoot: string,
  source: string,
  target: string,
): void {
  (store.data[projectRoot] ??= {})[source] = target;
}

/** Returns a warning if the local state file had become malformed and was moved aside. */
export function saveSymlinkApprovals(store: SymlinkApprovalStore): string | undefined {
  return writeLocalStateKey(store.path, SYMLINK_APPROVALS_KEY, store.data);
}
