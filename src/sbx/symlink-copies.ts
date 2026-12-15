import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import {
  isSymlinkApproved,
  loadSymlinkApprovals,
  recordSymlinkApproval,
  saveSymlinkApprovals,
} from './symlink-approvals.js';
import { localStatePath } from '../local-state.js';
import { scanForExternalSymlinks, type SymlinkCandidate } from './symlink-scan.js';
import { promptSymlinkChecklist, type ChecklistOutcome } from './symlink-approval-prompt.js';

// Ties the scan (symlink-scan.ts) and the approval store (symlink-approvals.ts)
// together into the files to copy into the sandbox. Each approved target is
// handed to the generic script as `--copy <target>`, which copies the file to
// the identical absolute path inside the sandbox on every start, so the
// project's existing (otherwise dangling) symlink resolves without rewriting.
//
// `--copy` only takes regular files inside the host's home folder, so a
// candidate whose target is a folder, lies outside the home folder or is not
// a regular file stops the launch before anything is asked.

export interface SymlinkCopyPlan {
  /** Approved candidates, each copied into the sandbox via `copyArgs`. */
  copies: SymlinkCandidate[];
  /** Ready to append to the generic script's argv: ['--copy', '/abs/file', ...]. */
  copyArgs: string[];
  declined: SymlinkCandidate[];
  /** From the scan: slow-subfolder notices; a malformed state file moved aside. */
  warnings: string[];
  /** Non-empty ⇒ the launch must stop. */
  errors: string[];
}

export interface ResolveSymlinkCopyPlanOptions {
  projectRoot: string;
  excludeDirs?: string[];
  warnMs?: number;
  /** The host's home folder, which every copied target must lie inside. */
  home?: string;
  /** Overrides the local state file holding the approvals — for tests. */
  approvalsPath?: string;
  /** Overrides the interactive checklist — for tests. Called only with not-yet-approved candidates. */
  select?: (candidates: SymlinkCandidate[]) => Promise<ChecklistOutcome>;
}

/** Why `target` cannot be copied into the sandbox, or undefined when it can. */
export function uncopyableReason(target: string, home: string): string | undefined {
  const rel = relative(home, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return 'target is outside your home folder; only files inside it can be copied into the sandbox';
  }
  let stats;
  try {
    stats = statSync(target);
  } catch {
    return 'target does not exist on the host';
  }
  if (stats.isDirectory()) return 'target is a folder; only files can be copied into the sandbox';
  if (!stats.isFile()) return 'target is not a regular file; only files can be copied into the sandbox';
  return undefined;
}

export async function resolveSymlinkCopyPlan(options: ResolveSymlinkCopyPlanOptions): Promise<SymlinkCopyPlan> {
  const scan = scanForExternalSymlinks(options.projectRoot, {
    ...(options.excludeDirs !== undefined && { excludeDirs: options.excludeDirs }),
    ...(options.warnMs !== undefined && { warnMs: options.warnMs }),
  });

  const result: SymlinkCopyPlan = {
    copies: [],
    copyArgs: [],
    declined: [],
    warnings: scan.warnings,
    errors: scan.errors,
  };
  const home = options.home ?? homedir();
  for (const candidate of scan.candidates) {
    const reason = uncopyableReason(candidate.target, home);
    if (reason !== undefined) result.errors.push(`${candidate.source} -> ${candidate.target}: ${reason}`);
  }
  if (scan.candidates.length === 0 || result.errors.length > 0) return result;

  const loaded = loadSymlinkApprovals(options.approvalsPath ?? localStatePath());
  if (loaded.warning !== undefined) result.warnings.push(loaded.warning);
  const store = loaded.store;
  const pending = scan.candidates.filter(
    (c) => !isSymlinkApproved(store, options.projectRoot, c.source, c.target),
  );
  const approved = new Set(scan.candidates.filter((c) => !pending.includes(c)));
  let storeChanged = false;

  if (pending.length > 0) {
    let outcome: ChecklistOutcome;
    if (options.select !== undefined) {
      outcome = await options.select(pending);
    } else if (process.stdin.isTTY) {
      outcome = await promptSymlinkChecklist(options.projectRoot, pending);
    } else {
      result.warnings.push(
        `no terminal to ask about ${pending.length} project symlink(s) pointing outside the project dir; declining them for this launch`,
      );
      outcome = pending.map(() => false);
    }
    if (outcome === null) {
      result.errors.push('symlink approval aborted (Ctrl+C)');
      return result;
    }
    pending.forEach((candidate, i) => {
      if (outcome[i]) {
        recordSymlinkApproval(store, options.projectRoot, candidate.source, candidate.target);
        storeChanged = true;
        approved.add(candidate);
      }
    });
  }

  for (const candidate of scan.candidates) {
    if (approved.has(candidate)) {
      result.copies.push(candidate);
      result.copyArgs.push('--copy', candidate.target);
    } else {
      result.declined.push(candidate);
    }
  }

  if (storeChanged) {
    const warning = saveSymlinkApprovals(store);
    if (warning !== undefined) result.warnings.push(warning);
  }
  return result;
}
