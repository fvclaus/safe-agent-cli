#!/usr/bin/env bun
import chalk from 'chalk';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { expandHome, formatGenerateSummary, generateClaudeLocalMd } from '../claude-fragments.js';
import { LAUNCH_LOG_PLUGIN_NAME, log, recordCapturedOutput } from '../launch-log.js';
import { gitDir, gitRepoDetectedMessage, missingMandatoryGithub } from '../git-remote.js';
import { hasRtkHook } from '../rtk.js';
import { ensureClaudeSandboxSetting } from '../claude-sandbox-setting.js';
import { claudeSettingsPaths, SKIP_SETTINGS_SCHEMA_FLAG, verifyClaudeSettingsOrExit } from '../claude-settings-validation.js';
import { ensureDefaultModel } from '../default-model.js';
import { ensureDefaultEffortLevel } from '../default-effort-level.js';
import { isGithubConfigured } from '../sbx/github-secret.js';
import {
  requireGenericScript,
  resolveSandboxName,
  runGenericScript,
  runGenericScriptCaptured,
} from '../sbx/generic-script.js';
import { installLaunchLogIntoSandbox } from '../sbx/launch-log.js';
import { skillStoreWarnings } from '../sbx/skill-store-drift.js';
import { mergeSettingsSbxIntoSandbox } from '../sbx/merge-settings.js';
import { loadSettingsSbx } from '../sbx/settings-sbx.js';
import { copySymlinkFilesIntoSandbox } from '../sbx/symlink-copy.js';
import { resolveSymlinkMountPlan } from '../sbx/symlink-mounts.js';
import { loadUserSettings } from '../user-settings.js';
import { acquireSessionLock, releaseSessionLock } from '../session-lock.js';
import { resolveForeignGeneratedClaudeMds } from '../generated-claude-md-check.js';

interface Args {
  genericScript?: string;
  skipSettingsSchema: boolean;
  /** Everything after `--`: the launch command handed to the generic script verbatim. */
  launchCommand: string[];
}

function parseArgs(argv: string[]): Args {
  const args: Args = { skipSettingsSchema: false, launchCommand: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // Everything past the first `--` belongs to the generic script, not us —
    // stop parsing so a flag meant for it is never swallowed here.
    if (a === '--') {
      args.launchCommand = argv.slice(i + 1);
      break;
    }
    if (a === '--generic-script') {
      const value = argv[++i];
      if (value !== undefined) args.genericScript = value;
    } else if (a?.startsWith('--generic-script=')) {
      args.genericScript = a.slice('--generic-script='.length);
    } else if (a === SKIP_SETTINGS_SCHEMA_FLAG) {
      args.skipSettingsSchema = true;
    } else if (a === '--help' || a === '-h') {
      printHelp();
      process.exit(0);
    } else if (a === '--gh' || a === '--github' || a?.startsWith('--gh=') || a?.startsWith('--github=')) {
      throw new Error(
        `${a} is not supported by sbx-claude-code — GitHub access inside sbx is proxy-managed. ` +
        'Configure it with `sbx secret set github` instead.',
      );
    } else {
      throw new Error(`unrecognized flag: ${a}\nUse '--' to pass flags through to the launch command instead.`);
    }
  }
  return args;
}

function printHelp(): void {
  process.stdout.write(`Usage: sbx-claude-code --generic-script <path> [--skip-settings-schema] -- <command...>

Runs Claude Code inside an sbx (Docker Sandboxes) sandbox, wiring up
user-authored hooks (e.g. desktop notifications relayed to the host) that the
sandbox-creation script alone doesn't know about.

Required:
  --generic-script <path>   Script that knows how to build/name the sandbox
                             (e.g. claude-generic.sh). Must support the
                             'build' and 'resolve-name' commands, and must be
                             executable — it's run directly (not via bash), so
                             its own shebang picks the interpreter (bash,
                             bun, ...).
                             No default — must be passed explicitly.

  -- <command...>           Everything after '--' is passed to the generic
                             script verbatim as the final launch step, once
                             the sandbox is built and set up. Nothing is
                             assumed about the script's command names — with
                             claude-generic.sh this is typically '-- run'.

                             Any switches AFTER the command name are also
                             forwarded to 'build' (not to 'resolve-name').
                             '--clone' is rejected, since it changes the
                             sandbox name.

Optional:
  --skip-settings-schema    Skip validating the Claude settings files below
                             against the schemastore schema (cached for the
                             host's claude --version, fetched again when it
                             changes). JSON syntax is still checked.

Validates (hard error on invalid JSON, a schema violation, or a failed
schema fetch) ~/.claude/settings.json, the project's .claude/settings.json
and .claude/settings.local.json, and ~/.claude/settings-sbx.json.

Reads (required, hard error if missing or malformed):
  ~/.claude/settings-sbx.json   User-authored settings.json overlay: every key
                                 it declares (must include "hooks") is merged
                                 into the sandbox's in-container
                                 ~/.claude/settings.json, overwriting only
                                 those keys — everything else Claude Code
                                 itself wrote survives.

Also honors claudeFragmentsDir / sbxSymlinkScanExcludeDirs / defaultClaudeModel
from ~/.config/safe-agent-cli/settings.json, same as safe-claude-code —
generates CLAUDE.local.md (isolation: sbx) before the sandbox starts. GitHub-scoped
fragments are matched based on whether a "github" sbx secret is configured
(\`sbx secret ls --service github\`) — there is no --gh/--github flag here;
GitHub access under sbx is proxy-managed, configure it with
\`sbx secret set github\`.

Project symlinks whose target lives outside the project dir (e.g. \`.env\` ->
a real secrets file under $HOME) dangle inside sbx, since only the project
dir is mounted in. Before 'build' runs, the project is scanned for such
symlinks; the ones not yet approved for this sandbox are shown together in
one checklist (↑/↓ move, Space toggle, a all/none, Enter confirm; approval
remembered in ~/.config/safe-agent-cli/state.json).
Directory targets are passed to 'build' as \`--bind-mount <path>\` (your
claude-generic.sh must support this flag) — live, two-way. File targets are
copied in via \`sbx cp\` after the sandbox exists — one-way, refreshed every
launch, listed in CLAUDE.local.md when claudeFragmentsDir is set. A relative
target is resolved against the symlink's own folder first: if it stays inside
the project nothing is needed, otherwise it goes through the same approval as
an absolute one. A target that does not exist on the host aborts the launch.
Caveat: with a generic-script mode that works in a private clone of the
project (e.g. --clone) the sandbox's project path differs from the host's, so
a relative link pointing outside the project can still dangle there.

Status output: everything printed above also goes into a launch log that a
mod, copied into the sandbox's ~/.claude/skills, shows inside Claude Code's
fullscreen renderer (which hides pre-launch output). It stays open until
dismissed when there is a warning, and closes itself after 30 seconds
otherwise.

Example:
  sbx-claude-code --generic-script ~/workspace/infrastructure/sbx/claude-generic.sh -- run
`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  await resolveForeignGeneratedClaudeMds(process.cwd(), log);
  const genericScript = requireGenericScript(args.genericScript);
  if (args.launchCommand.length === 0) {
    throw new Error(
      'a launch command is required after `--`.\n' +
      'sbx-claude-code makes no assumption about what the generic script calls its launch ' +
      'command, so pass it explicitly — e.g. `-- run` for claude-generic.sh.',
    );
  }

  const settingsSbxPath = join(homedir(), '.claude', 'settings-sbx.json');
  await verifyClaudeSettingsOrExit([...claudeSettingsPaths(), settingsSbxPath], args.skipSettingsSchema, log);

  // The first token is the launch command's own name — the script's business,
  // and meaningless to `build`. Everything after it is forwarded to `build`.
  // `resolve-name` is called without switches, so a switch that changes the
  // sandbox name (--clone) would make us prepare one sandbox and launch another.
  const launchSwitches = args.launchCommand.slice(1);
  if (launchSwitches.includes('--clone')) {
    throw new Error(
      '--clone is not supported: resolve-name is called without switches, so the sandbox ' +
      'that gets prepared would not be the one launched.',
    );
  }

  // resolve-name doesn't require the sandbox to already be built, so this can
  // run ahead of the build step — needed early so the session lock (acquired
  // next) knows whether GitHub is configured before doing anything else.
  const sandboxName = resolveSandboxName(genericScript);
  log(chalk.bold.green('OK:') + ` resolved sandbox name: ${sandboxName}`);

  // sbx proxies GitHub credentials into the container itself (see
  // sbx/github-secret.ts) — there's no --gh flag to wire up, only whether a
  // "github" service secret is configured for this sandbox.
  const github = isGithubConfigured(sandboxName);
  log(chalk.bold.green('OK:') + ` github: ${github ? 'configured (sbx secret)' : 'not configured'}`);

  const detectedGitDir = gitDir();
  if (detectedGitDir !== undefined && missingMandatoryGithub(github, true)) {
    log(
      chalk.bold.red('ERROR:') +
        ` ${gitRepoDetectedMessage(detectedGitDir)}; configure it with \`sbx secret set github\`.`,
    );
    process.exit(1);
  }

  // sbx-claude-code doesn't wire up --gcp yet, so this is always false here.
  acquireSessionLock(process.cwd(), { agent: 'claude', isolation: 'sbx', github, gcp: false });
  process.on('exit', releaseSessionLock);
  process.on('SIGINT',  () => { releaseSessionLock(); process.exit(130); });
  process.on('SIGTERM', () => { releaseSessionLock(); process.exit(143); });

  // The sbx (Docker sandboxes) container already provides isolation; Claude
  // Code's own bwrap-based sandbox running again inside it is redundant and
  // can conflict (nested sandboxing). Writes to the project's
  // .claude/settings.local.json — the generic script bind-mounts this
  // directory into the sandbox at the same path, so this is the same file
  // Claude Code reads once launched inside the container.
  ensureClaudeSandboxSetting(false, log);
  await ensureDefaultEffortLevel(log);

  const settingsSbx = loadSettingsSbx(settingsSbxPath);
  log(chalk.bold.green('OK:') + ` loaded ${settingsSbxPath}`);

  const userSettings = loadUserSettings(log);
  ensureDefaultModel(userSettings.defaultClaudeModel, log);

  // Project symlinks whose target lives outside the project dir (e.g. `.env`
  // -> a real secrets file under $HOME) dangle inside sbx, since only the
  // project dir is mounted in. Directory targets get bind-mounted; file
  // targets are pushed in later, once the sandbox exists — see
  // symlink-mounts.ts / symlink-copy.ts. Must run before `build` so the
  // --bind-mount switches it needs are already known.
  const symlinkPlan = await resolveSymlinkMountPlan({
    projectRoot: process.cwd(),
    sandboxName,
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
    log('Fix or remove the broken symlink(s) before launching.');
    process.exit(1);
  }
  for (const declined of symlinkPlan.declined) {
    log(chalk.bold.yellow('SKIP:') + ` not exposing ${declined.source} -> ${declined.target} (declined)`);
  }
  if (symlinkPlan.mounted.length > 0) {
    log(
      chalk.bold.green('OK:') +
        ` bind-mounting ${symlinkPlan.mounted.length} symlink target dir(s) into sandbox '${sandboxName}': ` +
        symlinkPlan.mounted.map((m) => m.target).join(', '),
    );
  }

  log(chalk.bold.cyan('>>') + ` ${genericScript} ${['build', ...launchSwitches, ...symlinkPlan.bindMountArgs].join(' ')}`);
  recordCapturedOutput(await runGenericScriptCaptured(genericScript, ['build', ...launchSwitches, ...symlinkPlan.bindMountArgs]));

  if (symlinkPlan.fileCopies.length > 0) {
    copySymlinkFilesIntoSandbox(sandboxName, symlinkPlan.fileCopies);
    log(
      chalk.bold.green('OK:') +
        ` copied ${symlinkPlan.fileCopies.length} symlink target file(s) into sandbox '${sandboxName}' ` +
        `(one-way, refreshed every launch): ${symlinkPlan.fileCopies.map((c) => c.target).join(', ')}`,
    );
  }

  if (userSettings.claudeFragmentsDir) {
    const dir = expandHome(userSettings.claudeFragmentsDir, homedir());
    // sbx-claude-code doesn't wire up --gcp yet, so gcp-scoped fragments never match here.
    const result = generateClaudeLocalMd(
      dir,
      process.cwd(),
      { isolation: 'sbx', github, githubMasked: false, gcp: false, rtk: hasRtkHook(settingsSbx.values) },
      symlinkPlan.fileCopies.map((c) => c.target),
    );
    log(
      chalk.bold.green('OK:') +
        ` generated CLAUDE.local.md from ${formatGenerateSummary(result, dir)}`,
    );
  }

  mergeSettingsSbxIntoSandbox(sandboxName, settingsSbx);
  const mergedKeys = Object.keys(settingsSbx.values).join(', ');
  log(chalk.bold.green('OK:') + ` merged {${mergedKeys}} from ${settingsSbxPath} into sandbox '${sandboxName}'`);

  // Skills reach the sandbox through sbx's own skill store; this only checks
  // that the store matches ~/.claude/skills — see skill-store-drift.ts.
  const storeWarnings = skillStoreWarnings(homedir(), LAUNCH_LOG_PLUGIN_NAME);
  for (const w of storeWarnings) log(chalk.bold.yellow('WARNING:') + ` ${w}`);
  if (storeWarnings.length === 0) log(chalk.bold.green('OK:') + ' sbx skill store matches ~/.claude/skills');

  log(chalk.bold.cyan('>>') + ` ${genericScript} ${args.launchCommand.join(' ')}`);
  installLaunchLogIntoSandbox(sandboxName);
  runGenericScript(genericScript, args.launchCommand);
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  process.stderr.write(`ERROR: ${msg}\n`);
  process.exit(1);
});
