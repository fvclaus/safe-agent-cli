#!/usr/bin/env bun
import { SKIP_UPDATE_FLAG } from '../claude-update.js';
import { SKIP_SETTINGS_SCHEMA_FLAG } from '../claude-settings-validation.js';
import { log } from '../launch-log.js';
import { hostPorts } from '../sbx/host-ports.js';
import { runHostSteps } from '../sbx/host-steps.js';
import { launchClaude, openShell, prepareSandbox } from '../sbx/lifecycle/lifecycle.js';
import { resolveProject } from '../sbx/lifecycle/project.js';
import { runHub } from '../sbx/messaging/bridge.js';
import { NOTIFY_COMMAND_ENV, runRelay } from '../sbx/notify/relay.js';

interface Args {
  command: 'launch' | 'shell';
  skipSettingsSchema: boolean;
  skipUpdate: boolean;
  /** Everything after `--`, passed on to claude. */
  claudeArgs: string[];
}

export function parseArgs(argv: readonly string[]): Args | 'help' {
  const args: Args = { command: 'launch', skipSettingsSchema: false, skipUpdate: false, claudeArgs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      args.claudeArgs = argv.slice(i + 1);
      break;
    }
    if (a === SKIP_SETTINGS_SCHEMA_FLAG) args.skipSettingsSchema = true;
    else if (a === SKIP_UPDATE_FLAG) args.skipUpdate = true;
    else if (a === '--help' || a === '-h') return 'help';
    else if (a === 'shell' && i === 0) args.command = 'shell';
    else throw new Error(`unrecognized argument: ${a}\nUse '--' to pass arguments to claude.`);
  }
  if (args.command === 'shell' && args.claudeArgs.length > 0) {
    throw new Error("'shell' takes no arguments after '--'");
  }
  return args;
}

function printHelp(): void {
  const ports = hostPorts();
  process.stdout.write(`Usage: sbx-claude-code [--skip-settings-schema] [--skip-update] [-- <claude args...>]
       sbx-claude-code shell [--skip-settings-schema] [--skip-update]

Runs Claude Code in an sbx (Docker Sandboxes) microVM for the project the
current folder belongs to (the nearest folder with a .git entry, else the
current folder), creating and maintaining the sandbox itself.

  shell                     Prepare the sandbox as for a launch, then open bash
                            in it instead of Claude.
  --skip-settings-schema    Skip validating the Claude settings files against
                            the schemastore schema (JSON syntax is still checked).
  --skip-update             Skip \`claude update\` inside the sandbox (otherwise it
                            runs at most once a day per sandbox).
  -- <claude args...>       Passed on to claude.

On the host, before the sandbox: the same steps as sbx-claude-code-generic
(generated CLAUDE.local.md check, settings validation, the GitHub check,
sandbox.enabled: false, effortLevel/model seeding, the project symlink scan,
CLAUDE.local.md generation, the skill store check).

Sandbox: claude-<project folder>-<hash>, created from the first Dockerfile of
  <project>/sbx/Dockerfile, sbxDockerfile in ~/.config/safe-agent-cli/settings.json,
  or the built-in minimal one (tagged safe-agent-cli/default:latest; start your
  own with FROM safe-agent-cli/default:latest to keep voice working).
  ~/.claude/{agents,commands,rules,hooks,output-styles,workflows} are mounted
  read-only (plus the folders their symlinks point into) and linked into the
  sandbox's ~/.claude. A sandbox whose image or mounts changed is offered for
  recreation.

Every launch also:
  - adds localhost and sbxNetworkAllow to sbx's machine-wide network policy;
  - copies approved symlink targets and sbxCopyFiles into the sandbox;
  - copies the host's enabledPlugins, extraKnownMarketplaces, model,
    effortLevel, statusLine and crossSessionInbound into the sandbox's
    settings.json, installs the enabled plugins and copies keybindings.json;
  - connects the sandbox to the cross-session messaging hub (127.0.0.1:${ports.hub});
  - makes your microphone reachable for voice dictation (PipeWire TCP on
    127.0.0.1:${ports.voice}, no authentication, while the hub runs);
  - runs sbxNotifyCommand on the host for the sandbox's hook events, when set
    (relay on 127.0.0.1:${ports.relay}).

State: ~/.local/state/safe-agent-cli/sbx/ ($XDG_STATE_HOME/safe-agent-cli/sbx).
`);
}

async function main(): Promise<void> {
  const [first] = process.argv.slice(2);
  if (first === '__hub') {
    await runHub();
    return;
  }
  if (first === '__relay') {
    const command = process.env[NOTIFY_COMMAND_ENV];
    if (!command) throw new Error(`${NOTIFY_COMMAND_ENV} is not set`);
    runRelay(hostPorts().relay, command);
    return;
  }

  const args = parseArgs(process.argv.slice(2));
  if (args === 'help') {
    printHelp();
    return;
  }
  const { copies, userSettings } = await runHostSteps({ skipSettingsSchema: args.skipSettingsSchema });
  const project = resolveProject(userSettings.sbxDockerfile);
  const prepared = await prepareSandbox({
    project,
    userSettings,
    symlinkTargets: copies.map((c) => c.target),
    skipUpdate: args.skipUpdate,
  });
  const exitCode = args.command === 'shell' ? openShell(prepared) : await launchClaude(prepared, project, args.claudeArgs);
  process.exit(exitCode);
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    log('error', msg);
    process.exit(1);
  });
}
