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
import type { ChecklistOutcome } from '../checklist.js';
import { promptSymlinkChecklist } from './symlink-approval-prompt.js';

// Ties the scan (symlink-scan.ts) and the approval store (symlink-approvals.ts)
// together into the files to copy into the sandbox. Each approved target is
// copied to the identical absolute path inside the sandbox on every start
// (by sbx-claude-code's lifecycle, or by claude-sbx from the extension's
// copyFiles), so the project's existing (otherwise dangling) symlink resolves
// without rewriting. In clone mode an untracked symlink is copied to its own
// path instead — see clone-mode.ts.
//
// Only regular files inside the host's home folder can be copied in, so a
// candidate whose target is a folder, lies outside the home folder or is not
// a regular file stops the launch before anything is asked.

export interface SymlinkCopyPlan {
  /** Approved candidates, each copied into the sandbox. */
  copies: SymlinkCandidate[];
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
  /** Shows the checklist when there is a terminal; default: `promptSymlinkChecklist`. */
  prompt?: typeof promptSymlinkChecklist;
  /** Whether a terminal can show the checklist; default: stdin is a TTY. */
  interactive?: boolean;
  /** Without a terminal, stop on not-yet-approved candidates instead of declining them for this launch. */
  stopWithoutTerminal?: boolean;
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
  const scan = await scanForExternalSymlinks(options.projectRoot, {
    ...(options.excludeDirs !== undefined && { excludeDirs: options.excludeDirs }),
    ...(options.warnMs !== undefined && { warnMs: options.warnMs }),
  });

  const result: SymlinkCopyPlan = {
    copies: [],
    declined: [],
    warnings: scan.warnings,
    errors: scan.errors,
  };
  const home = options.home ?? homedir();
  for (const candidate of scan.candidates) {
    const reason = uncopyableReason(candidate.target, home);
    if (reason !== undefined) result.errors.push(`${candidate.source} -> ${candidate.target}: ${reason}`);
  }
  if (result.errors.length > 0) {
    result.errors.push('Fix or remove these symlink(s) before launching.');
    return result;
  }
  if (scan.candidates.length === 0) return result;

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
    } else if (options.interactive ?? Boolean(process.stdin.isTTY)) {
      outcome = await (options.prompt ?? promptSymlinkChecklist)(options.projectRoot, pending);
    } else if (options.stopWithoutTerminal) {
      result.errors.push(
        `no terminal to ask about ${pending.length} project symlink(s) pointing outside ${options.projectRoot}:\n` +
          pending.map((c) => `  ${c.source} -> ${c.target}`).join('\n') +
          '\nRun sbx-claude-code once from a terminal in that folder to approve or decline them.',
      );
      return result;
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
