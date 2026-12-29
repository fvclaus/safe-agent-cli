import { homedir } from 'node:os';
import { join } from 'node:path';
import { expandHome, formatGenerateSummary, generateClaudeLocalMd } from '../claude-fragments.js';
import { claudeSettingsPaths, verifyClaudeSettings } from '../claude-settings-validation.js';
import { ensureClaudeSandboxSetting } from '../claude-sandbox-setting.js';
import { ensureDefaultEffortLevel } from '../default-effort-level.js';
import { promptEffortLevelUpdate } from '../default-effort-level-prompt.js';
import { ensureDefaultModel } from '../default-model.js';
import { resolveForeignGeneratedClaudeMds } from '../generated-claude-md-check.js';
import { promptForeignGeneratedClaudeMds } from '../generated-claude-md-prompt.js';
import { gitDir, gitRepoDetectedMessage } from '../git-remote.js';
import { ErrorWithFixCommands, LAUNCH_LOG_PLUGIN_NAME, type Log } from '../launch-log.js';
import { verifyRtkVersion } from '../rtk.js';
import { loadUserSettings, type UserSettings } from '../user-settings.js';
import { resolveDanglingWorktrees } from '../worktrees/dangling-worktrees.js';
import { promptDanglingWorktrees } from '../worktrees/dangling-worktrees-prompt.js';
import {
  cloneLocalFiles,
  gitTrackedPaths,
  notIgnoredPaths,
  symlinkCopyPath,
  uncommittedPaths,
} from './clone-mode.js';
import { isGithubConfiguredGlobally } from './github-secret.js';
import { hostRtk, logHostRtk, type HostRtk } from './rtk-sbx.js';
import { checkSkillStore } from './skill-store-drift.js';
import { promptSymlinkChecklist } from './symlink-approval-prompt.js';
import { resolveSymlinkCopyPlan, uncopyableReason } from './symlink-copies.js';
import type { SymlinkCandidate } from './symlink-scan.js';

// The host-side preparation of an sbx launch, shared by sbx-claude-code and the
// claude-sbx extension (da-sbx-extension.ts). None of it needs a sandbox, a
// sandbox name or an image. A launch that must stop throws.

export interface HostStepsResult {
  /** Whether a global "github" sbx secret is configured. */
  github: boolean;
  /** Approved project symlinks whose targets are copied into the sandbox, to the identical absolute path. */
  copies: SymlinkCandidate[];
  /**
   * The host files to copy to the identical path in the sandbox: approved symlink targets and, with `clone`,
   * untracked approved symlinks themselves and the work folder's local files.
   */
  copyPaths: string[];
  userSettings: UserSettings;
  /** Whether rtk goes into the sandbox — see rtk-sbx.ts. */
  rtk: HostRtk;
}

/** Runs `body`, which shows one prompt and returns once it has unmounted, while nothing else draws on the terminal. */
export type WithTerminal = <T>(body: () => Promise<T>) => Promise<T>;

export interface HostStepsOptions {
  skipSettingsSchema: boolean;
  log: Log;
  /** The folder sbx mounts (or clones) as the project: the symlink scan covers it and its approvals belong to it. */
  projectRoot: string;
  /** The folder Claude starts in: its CLAUDE.local.md and .claude/settings.local.json are written. */
  workDir: string;
  /** Whether a terminal can show the prompts. */
  interactive: boolean;
  /**
   * Without a terminal, stop where a prompt would have asked (effort level, new symlinks) instead of going on
   * without an answer. Generated CLAUDE.local.md files of other folders stop the launch either way.
   */
  stopWithoutTerminal: boolean;
  /** Wraps every prompt, for a caller that draws on the terminal itself; default: the prompt just runs. */
  withTerminal?: WithTerminal;
  /** sbx clones the repository instead of mounting it — see clone-mode.ts. */
  clone?: boolean;
  /** Runs after the check for generated CLAUDE.local.md files of other folders, before anything else. */
  afterGeneratedClaudeMdCheck?: () => void;
}

export async function runHostSteps(options: HostStepsOptions): Promise<HostStepsResult> {
  const { log, projectRoot, workDir, interactive, withTerminal = (body) => body() } = options;
  await resolveForeignGeneratedClaudeMds(workDir, log, {
    interactive,
    prompt: (files) => withTerminal(() => promptForeignGeneratedClaudeMds(files)),
  });
  options.afterGeneratedClaudeMdCheck?.();

  await verifyClaudeSettings(claudeSettingsPaths(homedir(), workDir), options.skipSettingsSchema, log);

  // sbx proxies GitHub credentials into the container itself (see
  // github-secret.ts): there is no --gh flag to wire up, only whether a
  // global "github" service secret is configured.
  const github = isGithubConfiguredGlobally();
  log('ok', `github: ${github ? 'configured (global sbx secret)' : 'not configured'}`);
  const detectedGitDir = gitDir(workDir);
  if (detectedGitDir !== undefined && !github) {
    throw new ErrorWithFixCommands(`${gitRepoDetectedMessage(detectedGitDir)}; configure GitHub access with:`, [
      'sbx secret set github',
    ]);
  }
  await resolveDanglingWorktrees(workDir, log, { interactive }, {
    prompt: (root, worktrees) => withTerminal(() => promptDanglingWorktrees(root, worktrees)),
  });

  ensureClaudeSandboxSetting(false, log, workDir);
  await ensureDefaultEffortLevel(log, {
    cwd: workDir,
    isInteractive: interactive,
    stopWithoutTerminal: options.stopWithoutTerminal,
    prompt: (props) => withTerminal(() => promptEffortLevelUpdate(props)),
  });
  const userSettings = loadUserSettings();
  ensureDefaultModel(userSettings.defaultClaudeModel, log, workDir);
  if (userSettings.checkRtk) verifyRtkVersion(log);
  const rtk = hostRtk();
  logHostRtk(rtk, log);

  // Project symlinks whose target lives outside the project dir (e.g. `.env`
  // -> a real secrets file under $HOME) dangle inside sbx, since only the
  // project dir is mounted in. Approved targets are copied in — see
  // symlink-copies.ts.
  const symlinkPlan = await resolveSymlinkCopyPlan({
    projectRoot,
    interactive,
    stopWithoutTerminal: options.stopWithoutTerminal,
    prompt: (root, candidates) => withTerminal(() => promptSymlinkChecklist(root, candidates)),
    ...(userSettings.sbxSymlinkScanExcludeDirs !== undefined && {
      excludeDirs: userSettings.sbxSymlinkScanExcludeDirs,
    }),
  });
  for (const warning of symlinkPlan.warnings) {
    log('warning', warning);
  }
  if (symlinkPlan.errors.length > 0) {
    throw new Error(symlinkPlan.errors.join('\n'));
  }
  for (const declined of symlinkPlan.declined) {
    log('skip', `not exposing ${declined.source} -> ${declined.target} (declined)`);
  }
  const tracked = options.clone ? gitTrackedPaths(projectRoot) : undefined;
  const symlinkCopyPaths = symlinkPlan.copies.map((c) => symlinkCopyPath(c, tracked));
  throwOnUncopyable(symlinkCopyPaths);
  if (symlinkPlan.copies.length > 0) {
    log(
      'ok', `copying ${symlinkPlan.copies.length} symlink target file(s) into the sandbox ` +
        `(one-way, refreshed every launch): ${symlinkCopyPaths.join(', ')}`,
    );
  }

  if (userSettings.claudeFragmentsDir) {
    const dir = expandHome(userSettings.claudeFragmentsDir, homedir());
    // gcp is not wired up for sbx, so fragments scoped to it never match here.
    const result = generateClaudeLocalMd(
      dir,
      workDir,
      { isolation: 'sbx', github, githubMasked: false, gcp: false, rtk: rtk.kind === 'ready' },
      symlinkCopyPaths,
    );
    log('ok', `generated CLAUDE.local.md from ${formatGenerateSummary(result, dir)}`);
  }

  const copyPaths = [...symlinkCopyPaths];
  if (options.clone) {
    copyPaths.push(...prepareCloneLocalFiles(projectRoot, workDir, log));
  }

  // Skills reach the sandbox through sbx's own skill store; this only checks
  // that the store matches ~/.claude/skills — see skill-store-drift.ts.
  const store = checkSkillStore(homedir(), LAUNCH_LOG_PLUGIN_NAME);
  for (const f of store.fixed) log('ok', f);
  for (const w of store.warnings) log('warning', w);
  if (store.warnings.length === 0) log('ok', 'sbx skill store matches ~/.claude/skills');

  return { github, copies: symlinkPlan.copies, copyPaths, userSettings, rtk };
}

/** Stops the launch when a file to copy is one sbx cannot copy in. */
function throwOnUncopyable(paths: string[]): void {
  const home = homedir();
  const errors = paths.flatMap((p) => {
    const reason = uncopyableReason(p, home);
    return reason === undefined ? [] : [`${p}: ${reason}`];
  });
  if (errors.length > 0) throw new Error(errors.join('\n'));
}

/**
 * Clone mode: the work folder's local files to copy into the clone, after warning about what the clone lacks
 * or could pick up — see clone-mode.ts.
 */
function prepareCloneLocalFiles(projectRoot: string, workDir: string, log: Log): string[] {
  const localFiles = cloneLocalFiles(workDir);
  throwOnUncopyable(localFiles);
  if (localFiles.length > 0) {
    log('ok', `clone: copying ${localFiles.join(', ')} into the clone (one-way, refreshed every launch)`);
  }
  for (const path of notIgnoredPaths(projectRoot, localFiles)) {
    log('warning', `clone: ${path} is not ignored by git; the agent could commit the copy in the clone`);
  }
  const local = new Set(localFiles);
  const uncommitted = uncommittedPaths(projectRoot).filter((p) => !local.has(join(projectRoot, p)));
  if (uncommitted.length > 0) {
    log(
      'warning',
      `clone: the clone holds only the last commit; ${uncommitted.length} uncommitted change(s) in ` +
        `${projectRoot} stay on the host:\n${uncommitted.join('\n')}`,
    );
  }
  return localFiles;
}
