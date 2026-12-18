#!/usr/bin/env bun
import { log } from '../launch-log.js';
import { SKIP_SETTINGS_SCHEMA_FLAG } from '../claude-settings-validation.js';
import { genericScriptArgs, requireGenericScript, runGenericScript } from '../sbx/generic-script.js';
import { runHostSteps } from '../sbx/host-steps.js';
import { shellJoin } from '../shell-quote.js';

export interface Args {
  genericScript?: string;
  skipSettingsSchema: boolean;
  clone: boolean;
  /** Everything after `--`: the launch command handed to the generic script verbatim. */
  launchCommand: string[];
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { skipSettingsSchema: false, clone: false, launchCommand: [] };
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
    } else if (a === '--clone') {
      args.clone = true;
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
  process.stdout.write(`Usage: sbx-claude-code-generic --generic-script <path> [--clone] [--skip-settings-schema] -- <command...>

Prepares the project on the host, then hands over to a user-supplied script
that creates the sbx (Docker Sandboxes) sandbox and runs Claude Code in it.

Required:
  --generic-script <path>   The script that creates and launches the sandbox
                             (e.g. claude-generic.sh). Must be executable —
                             it's run directly (not via bash), so its own
                             shebang picks the interpreter (bash, bun, ...).
                             Must accept '--copy <absolute path>' (copy that
                             host file's content, following symlinks, to the
                             same path in the sandbox) and '--clone' (create
                             the sandbox in sbx's clone mode).
                             No default — must be passed explicitly.

  -- <command...>           Everything after '--' is passed to the generic
                             script verbatim, followed by '--clone' (with
                             --clone) and one '--copy <path>' per file to
                             copy — with claude-generic.sh typically '-- run'.

Optional:
  --clone                   The agent works on sbx's private clone of the
                             repository (committed HEAD only, at the project's
                             host path) instead of the host folder. The launch
                             folder's CLAUDE.local.md and
                             .claude/settings.local.json and every approved
                             symlink git does not track are copied in as well;
                             uncommitted host changes and copied files git
                             does not ignore are named in a warning. The
                             agent's commits come back through the
                             sandbox-<name> git remote on the host.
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
  let genericScript = '';
  const { copyPaths } = await runHostSteps({
    skipSettingsSchema: args.skipSettingsSchema,
    clone: args.clone,
    afterGeneratedClaudeMdCheck: () => {
      genericScript = requireGenericScript(args.genericScript);
      if (args.launchCommand.length === 0) {
        throw new Error(
          'a launch command is required after `--`.\n' +
          'sbx-claude-code-generic makes no assumption about what the generic script calls its launch ' +
          'command, so pass it explicitly — e.g. `-- run` for claude-generic.sh.',
        );
      }
    },
  });

  const scriptArgs = genericScriptArgs(args.launchCommand, args.clone, copyPaths);
  // Logged before and again after the run: Claude Code's fullscreen renderer
  // hides the first line while the session lasts.
  const commandLine = shellJoin([genericScript, ...scriptArgs]);
  log('info', `running ${commandLine}`);
  try {
    runGenericScript(genericScript, scriptArgs);
  } finally {
    log('info', `ran ${commandLine}`);
  }
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    log('error', msg);
    process.exit(1);
  });
}
