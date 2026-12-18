import { homedir } from 'node:os';
import { join } from 'node:path';
import { expandHome, formatGenerateSummary, generateClaudeLocalMd } from '../claude-fragments.js';
import { claudeSettingsPaths, verifyClaudeSettingsOrExit } from '../claude-settings-validation.js';
import { ensureClaudeSandboxSetting } from '../claude-sandbox-setting.js';
import { ensureDefaultEffortLevel } from '../default-effort-level.js';
import { ensureDefaultModel } from '../default-model.js';
import { resolveForeignGeneratedClaudeMds } from '../generated-claude-md-check.js';
import { gitDir, gitRepoDetectedMessage } from '../git-remote.js';
import { LAUNCH_LOG_PLUGIN_NAME, log } from '../launch-log.js';
import { loadUserSettings, type UserSettings } from '../user-settings.js';
import {
  cloneLocalFiles,
  gitTrackedPaths,
  notIgnoredPaths,
  symlinkCopyPath,
  uncommittedPaths,
} from './clone-mode.js';
import { isGithubConfiguredGlobally } from './github-secret.js';
import { sbxProjectRoot } from './project-root.js';
import { checkSkillStore } from './skill-store-drift.js';
import { resolveSymlinkCopyPlan, uncopyableReason } from './symlink-copies.js';
import type { SymlinkCandidate } from './symlink-scan.js';

// The host-side preparation shared by both sbx entrypoints
// (sbx-claude-code-generic and sbx-claude-code). None of it needs a sandbox,
// a sandbox name or an image.

export interface HostStepsResult {
  /** Whether a global "github" sbx secret is configured. */
  github: boolean;
  /** Approved project symlinks whose targets are copied into the sandbox, to the identical absolute path. */
  copies: SymlinkCandidate[];
  /**
   * The host files a generic script copies to the identical path in the sandbox, one `--copy` each: approved
   * symlink targets and, with `clone`, untracked approved symlinks themselves and the launch folder's local files.
   */
  copyPaths: string[];
  userSettings: UserSettings;
}

export interface HostStepsOptions {
  skipSettingsSchema: boolean;
  /** The generic script creates the sandbox with `--clone` — see clone-mode.ts. */
  clone?: boolean;
  /** Runs after the check for generated CLAUDE.local.md files of other folders, before anything else. */
  afterGeneratedClaudeMdCheck?: () => void;
}

export async function runHostSteps(options: HostStepsOptions): Promise<HostStepsResult> {
  await resolveForeignGeneratedClaudeMds(process.cwd(), log);
  options.afterGeneratedClaudeMdCheck?.();

  await verifyClaudeSettingsOrExit(claudeSettingsPaths(), options.skipSettingsSchema, log);

  // sbx proxies GitHub credentials into the container itself (see
  // github-secret.ts): there is no --gh flag to wire up, only whether a
  // global "github" service secret is configured.
  const github = isGithubConfiguredGlobally();
  log('ok', `github: ${github ? 'configured (global sbx secret)' : 'not configured'}`);
  const detectedGitDir = gitDir();
  if (detectedGitDir !== undefined && !github) {
    log('error', `${gitRepoDetectedMessage(detectedGitDir)}; configure GitHub access with:`);
    log('error', '  sbx secret set github', { command: true });
    process.exit(1);
  }
  if (options.clone && detectedGitDir === undefined) {
    log('error', '--clone needs a git repository: sbx clones the repository the launch folder belongs to.');
    process.exit(1);
  }

  ensureClaudeSandboxSetting(false, log);
  await ensureDefaultEffortLevel(log);
  const userSettings = loadUserSettings(log);
  ensureDefaultModel(userSettings.defaultClaudeModel, log);

  // Project symlinks whose target lives outside the project dir (e.g. `.env`
  // -> a real secrets file under $HOME) dangle inside sbx, since only the
  // project dir is mounted in. Approved targets are copied in — see
  // symlink-copies.ts.
  const projectRoot = sbxProjectRoot();
  const symlinkPlan = await resolveSymlinkCopyPlan({
    projectRoot,
    ...(userSettings.sbxSymlinkScanExcludeDirs !== undefined && {
      excludeDirs: userSettings.sbxSymlinkScanExcludeDirs,
    }),
  });
  for (const warning of symlinkPlan.warnings) {
    log('warning', warning);
  }
  if (symlinkPlan.errors.length > 0) {
    for (const error of symlinkPlan.errors) {
      log('error', error);
    }
    log('error', 'Fix or remove these symlink(s) before launching.');
    process.exit(1);
  }
  for (const declined of symlinkPlan.declined) {
    log('skip', `not exposing ${declined.source} -> ${declined.target} (declined)`);
  }
  const tracked = options.clone ? gitTrackedPaths(projectRoot) : undefined;
  const symlinkCopyPaths = symlinkPlan.copies.map((c) => symlinkCopyPath(c, tracked));
  exitOnUncopyable(symlinkCopyPaths);
  if (symlinkPlan.copies.length > 0) {
    log(
      'ok', `copying ${symlinkPlan.copies.length} symlink target file(s) into the sandbox ` +
        `(one-way, refreshed every launch): ${symlinkCopyPaths.join(', ')}`,
    );
  }

  if (userSettings.claudeFragmentsDir) {
    const dir = expandHome(userSettings.claudeFragmentsDir, homedir());
    // gcp is not wired up for sbx, and rtk is not installed in sbx sandboxes,
    // so fragments scoped to either never match here.
    const result = generateClaudeLocalMd(
      dir,
      process.cwd(),
      { isolation: 'sbx', github, githubMasked: false, gcp: false, rtk: false },
      symlinkCopyPaths,
    );
    log('ok', `generated CLAUDE.local.md from ${formatGenerateSummary(result, dir)}`);
  }

  const copyPaths = [...symlinkCopyPaths];
  if (options.clone) {
    copyPaths.push(...prepareCloneLocalFiles(projectRoot));
  }

  // Skills reach the sandbox through sbx's own skill store; this only checks
  // that the store matches ~/.claude/skills — see skill-store-drift.ts.
  const store = checkSkillStore(homedir(), LAUNCH_LOG_PLUGIN_NAME);
  for (const f of store.fixed) log('ok', f);
  for (const w of store.warnings) log('warning', w);
  if (store.warnings.length === 0) log('ok', 'sbx skill store matches ~/.claude/skills');

  return { github, copies: symlinkPlan.copies, copyPaths, userSettings };
}

/** Stops the launch when a file to copy is one `--copy` cannot take. */
function exitOnUncopyable(paths: string[]): void {
  const home = homedir();
  const errors = paths.flatMap((p) => {
    const reason = uncopyableReason(p, home);
    return reason === undefined ? [] : [`${p}: ${reason}`];
  });
  if (errors.length === 0) return;
  for (const error of errors) log('error', error);
  process.exit(1);
}

/**
 * Clone mode: the launch folder's local files to copy into the clone, after warning about what the clone lacks
 * or could pick up — see clone-mode.ts.
 */
function prepareCloneLocalFiles(projectRoot: string): string[] {
  const localFiles = cloneLocalFiles(process.cwd());
  exitOnUncopyable(localFiles);
  if (localFiles.length > 0) {
    log('ok', `--clone: copying ${localFiles.join(', ')} into the clone (one-way, refreshed every launch)`);
  }
  for (const path of notIgnoredPaths(projectRoot, localFiles)) {
    log('warning', `--clone: ${path} is not ignored by git; the agent could commit the copy in the clone`);
  }
  const local = new Set(localFiles);
  const uncommitted = uncommittedPaths(projectRoot).filter((p) => !local.has(join(projectRoot, p)));
  if (uncommitted.length > 0) {
    log(
      'warning',
      `--clone: the clone holds only the last commit; ${uncommitted.length} uncommitted change(s) in ` +
        `${projectRoot} stay on the host:\n${uncommitted.join('\n')}`,
    );
  }
  return localFiles;
}
