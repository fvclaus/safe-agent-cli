import chalk from 'chalk';
import { homedir } from 'node:os';
import { expandHome, formatGenerateSummary, generateClaudeLocalMd } from '../claude-fragments.js';
import { claudeSettingsPaths, verifyClaudeSettingsOrExit } from '../claude-settings-validation.js';
import { ensureClaudeSandboxSetting } from '../claude-sandbox-setting.js';
import { ensureDefaultEffortLevel } from '../default-effort-level.js';
import { ensureDefaultModel } from '../default-model.js';
import { resolveForeignGeneratedClaudeMds } from '../generated-claude-md-check.js';
import { gitDir, gitRepoDetectedMessage } from '../git-remote.js';
import { LAUNCH_LOG_PLUGIN_NAME, log } from '../launch-log.js';
import { loadUserSettings, type UserSettings } from '../user-settings.js';
import { isGithubConfiguredGlobally } from './github-secret.js';
import { sbxProjectRoot } from './project-root.js';
import { skillStoreWarnings } from './skill-store-drift.js';
import { resolveSymlinkCopyPlan } from './symlink-copies.js';
import type { SymlinkCandidate } from './symlink-scan.js';

// The host-side preparation shared by both sbx entrypoints
// (sbx-claude-code-generic and sbx-claude-code). None of it needs a sandbox,
// a sandbox name or an image.

export interface HostStepsResult {
  /** Whether a global "github" sbx secret is configured. */
  github: boolean;
  /** Approved project symlinks whose targets are copied into the sandbox, to the identical absolute path. */
  copies: SymlinkCandidate[];
  /** `--copy <target>` per approved symlink, for a generic script. */
  copyArgs: string[];
  userSettings: UserSettings;
}

export interface HostStepsOptions {
  skipSettingsSchema: boolean;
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
  log(chalk.bold.green('OK:') + ` github: ${github ? 'configured (global sbx secret)' : 'not configured'}`);
  const detectedGitDir = gitDir();
  if (detectedGitDir !== undefined && !github) {
    log(
      chalk.bold.red('ERROR:') +
        ` ${gitRepoDetectedMessage(detectedGitDir)}; configure GitHub access with \`sbx secret set github\`.`,
    );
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
  const symlinkPlan = await resolveSymlinkCopyPlan({
    projectRoot: sbxProjectRoot(),
    ...(userSettings.sbxSymlinkScanExcludeDirs !== undefined && {
      excludeDirs: userSettings.sbxSymlinkScanExcludeDirs,
    }),
  });
  for (const warning of symlinkPlan.warnings) {
    log(chalk.bold.yellow('WARNING:') + ` ${warning}`);
  }
  if (symlinkPlan.errors.length > 0) {
    for (const error of symlinkPlan.errors) {
      log(chalk.bold.red('ERROR:') + ` ${error}`);
    }
    log('Fix or remove these symlink(s) before launching.');
    process.exit(1);
  }
  for (const declined of symlinkPlan.declined) {
    log(chalk.bold.yellow('SKIP:') + ` not exposing ${declined.source} -> ${declined.target} (declined)`);
  }
  if (symlinkPlan.copies.length > 0) {
    log(
      chalk.bold.green('OK:') +
        ` copying ${symlinkPlan.copies.length} symlink target file(s) into the sandbox ` +
        `(one-way, refreshed every launch): ${symlinkPlan.copies.map((c) => c.target).join(', ')}`,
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
      symlinkPlan.copies.map((c) => c.target),
    );
    log(chalk.bold.green('OK:') + ` generated CLAUDE.local.md from ${formatGenerateSummary(result, dir)}`);
  }

  // Skills reach the sandbox through sbx's own skill store; this only checks
  // that the store matches ~/.claude/skills — see skill-store-drift.ts.
  const storeWarnings = skillStoreWarnings(homedir(), LAUNCH_LOG_PLUGIN_NAME);
  for (const w of storeWarnings) log(chalk.bold.yellow('WARNING:') + ` ${w}`);
  if (storeWarnings.length === 0) log(chalk.bold.green('OK:') + ' sbx skill store matches ~/.claude/skills');

  return { github, copies: symlinkPlan.copies, copyArgs: symlinkPlan.copyArgs, userSettings };
}
