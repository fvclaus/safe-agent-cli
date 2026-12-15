#!/usr/bin/env bun
import chalk from 'chalk';
import { homedir } from 'node:os';
import { expandHome, formatGenerateSummary, generateClaudeLocalMd } from '../claude-fragments.js';
import { LAUNCH_LOG_PLUGIN_NAME, log } from '../launch-log.js';
import { gitDir, gitRepoDetectedMessage } from '../git-remote.js';
import { claudeSettingsPaths, SKIP_SETTINGS_SCHEMA_FLAG, verifyClaudeSettingsOrExit } from '../claude-settings-validation.js';
import { ensureClaudeSandboxSetting } from '../claude-sandbox-setting.js';
import { ensureDefaultModel } from '../default-model.js';
import { ensureDefaultEffortLevel } from '../default-effort-level.js';
import { isGithubConfiguredGlobally } from '../sbx/github-secret.js';
import { genericScriptArgs, requireGenericScript, runGenericScript } from '../sbx/generic-script.js';
import { sbxProjectRoot } from '../sbx/project-root.js';
import { skillStoreWarnings } from '../sbx/skill-store-drift.js';
import { resolveSymlinkCopyPlan } from '../sbx/symlink-copies.js';
import { loadUserSettings } from '../user-settings.js';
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
        `${a} is not supported by sbx-claude-code-generic — GitHub access inside sbx is proxy-managed. ` +
        'Configure it with `sbx secret set github` instead.',
      );
    } else {
      throw new Error(`unrecognized flag: ${a}\nUse '--' to pass flags through to the launch command instead.`);
    }
  }
  return args;
}

function printHelp(): void {
  process.stdout.write(`Usage: sbx-claude-code-generic --generic-script <path> [--skip-settings-schema] -- <command...>

Prepares the project on the host, then hands over to a user-supplied script
that creates the sbx (Docker Sandboxes) sandbox and runs Claude Code in it.

Required:
  --generic-script <path>   The script that creates and launches the sandbox
                             (e.g. claude-generic.sh). Must be executable —
                             it's run directly (not via bash), so its own
                             shebang picks the interpreter (bash, bun, ...).
                             Must accept '--copy <absolute path>' (copy that
                             host file to the same path in the sandbox).
                             No default — must be passed explicitly.

  -- <command...>           Everything after '--' is passed to the generic
                             script verbatim, followed by one
                             '--copy <path>' per approved symlink target —
                             with claude-generic.sh typically '-- run'.

Optional:
  --skip-settings-schema    Skip validating the Claude settings files below
                             against the schemastore schema (cached for the
                             host's claude --version, fetched again when it
                             changes). JSON syntax is still checked.

Before handing over, on the host:
  - offers to delete CLAUDE.local.md files generated for other folders;
  - validates ~/.claude/settings.json and the project's .claude/settings.json
    and .claude/settings.local.json (hard error on invalid JSON, a schema
    violation, or a failed schema fetch);
  - stops in a git repository unless a global "github" sbx secret is
    configured (\`sbx secret set github\`);
  - seeds the project's effortLevel and model (defaultClaudeModel) into
    .claude/settings.local.json;
  - scans the project for symlinks whose target lives outside it (e.g. \`.env\`
    -> a secrets file under $HOME), which would dangle in the sandbox;
  - generates CLAUDE.local.md (isolation: sbx) when claudeFragmentsDir is set
    in ~/.config/safe-agent-cli/settings.json;
  - warns when sbx's skill store differs from ~/.claude/skills.

Symlinks: the ones not yet approved for this project are shown together in
one checklist (↑/↓ move, Space toggle, a all/none, Enter confirm; approval
remembered in ~/.config/safe-agent-cli/state.json). Each approved target is
passed on as \`--copy <target>\`: copied in on every launch, one-way, and
listed in CLAUDE.local.md. A target that does not exist, is a folder, is not
a regular file or lies outside your home folder stops the launch. A relative
target is resolved against the symlink's own folder first: if it stays inside
the project nothing is needed.

Example:
  sbx-claude-code-generic --generic-script ~/workspace/infrastructure/sbx/claude-generic.sh -- run
`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  await resolveForeignGeneratedClaudeMds(process.cwd(), log);
  const genericScript = requireGenericScript(args.genericScript);
  if (args.launchCommand.length === 0) {
    throw new Error(
      'a launch command is required after `--`.\n' +
      'sbx-claude-code-generic makes no assumption about what the generic script calls its launch ' +
      'command, so pass it explicitly — e.g. `-- run` for claude-generic.sh.',
    );
  }

  await verifyClaudeSettingsOrExit(claudeSettingsPaths(), args.skipSettingsSchema, log);

  // sbx proxies GitHub credentials into the container itself (see
  // sbx/github-secret.ts) — there's no --gh flag to wire up, only whether a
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
  // project dir is mounted in. The generic script copies approved targets in
  // via --copy — see symlink-copies.ts.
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
    log(
      chalk.bold.green('OK:') +
        ` generated CLAUDE.local.md from ${formatGenerateSummary(result, dir)}`,
    );
  }

  // Skills reach the sandbox through sbx's own skill store; this only checks
  // that the store matches ~/.claude/skills — see skill-store-drift.ts.
  const storeWarnings = skillStoreWarnings(homedir(), LAUNCH_LOG_PLUGIN_NAME);
  for (const w of storeWarnings) log(chalk.bold.yellow('WARNING:') + ` ${w}`);
  if (storeWarnings.length === 0) log(chalk.bold.green('OK:') + ' sbx skill store matches ~/.claude/skills');

  const scriptArgs = genericScriptArgs(args.launchCommand, symlinkPlan.copyArgs);
  log(chalk.bold.cyan('>>') + ` ${genericScript} ${scriptArgs.join(' ')}`);
  runGenericScript(genericScript, scriptArgs);
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  process.stderr.write(`ERROR: ${msg}\n`);
  process.exit(1);
});
