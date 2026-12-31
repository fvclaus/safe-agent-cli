#!/usr/bin/env bun
import { SKIP_UPDATE_FLAG } from '../claude-update.js';
import { SKIP_SETTINGS_SCHEMA_FLAG } from '../claude-settings-validation.js';
import { log, logFatal } from '../launch-log.js';
import { hostPorts } from '../host-ports.js';
import { runHostSteps } from '../sbx/host-steps.js';
import { sbxProjectRoot } from '../sbx/project-root.js';
import { ensureSbxDaemon } from '../sbx/lifecycle/daemon.js';
import { afterClaude, launchClaude, openShell, prepareSandbox } from '../sbx/lifecycle/lifecycle.js';
import { resolveProject } from '../sbx/lifecycle/project.js';
import { runHub } from '../sbx/messaging/bridge.js';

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

The sbx daemon is started first unless it runs already, without HTTP_PROXY,
HTTPS_PROXY and ALL_PROXY: it outlives this launch, and a proxy that ends with it
would cut every sandbox off. For a permanent proxy use sbx settings set proxy.

On the host, before the sandbox: the generated CLAUDE.local.md check, settings
validation, the GitHub check, the list of dangling git worktrees (asks GitHub
through the host's gh), sandbox.enabled: false, effortLevel/model seeding, the
project symlink scan, CLAUDE.local.md generation and the skill store check.

Sandbox: claude-<project folder>-<hash>, created from the first Dockerfile of
  <project>/sbx/Dockerfile, sbxDockerfile in ~/.config/safe-agent-cli/settings.json,
  or the built-in minimal one (tagged safe-agent-cli/default:latest; start your
  own with FROM safe-agent-cli/default:latest to keep voice working).
  ~/.claude/{agents,commands,rules,hooks,output-styles,workflows} are mounted
  read-only (plus the folders their symlinks point into) and linked into the
  sandbox's ~/.claude. It gets your global git user.name and user.email, copied
  once at creation (Docker's sbx/git-identity kit), so you are the author of
  commits made in it; without both, no sandbox is created. sbxMemory
  (e.g. "8g") and sbxCpus in settings.json limit what it may use of the host. A
  sandbox whose image, mounts or limits changed, or that lacks the kit, is
  offered for recreation.

Every launch also:
  - adds localhost and sbxNetworkAllow to sbx's machine-wide network policy;
  - copies approved symlink targets and sbxCopyFiles into the sandbox;
  - copies the host's enabledPlugins, extraKnownMarketplaces, model,
    effortLevel, statusLine, crossSessionInbound, outputStyle,
    autoMemoryEnabled and tui into the sandbox's settings.json, installs the
    enabled plugins and copies keybindings.json;
  - turns off Claude Code's session survey in the sandbox;
  - when the host's ~/.claude/settings.json runs the rtk hook, copies the
    host's rtk (1.2.0 or later) into the sandbox with its hook, and adds what
    it recorded there to the host's \`rtk gain\` (now and when Claude exits);
  - publishes one port of the sandbox on 127.0.0.1 (random, 61000-61999, kept
    for that sandbox) and points Lavish (lavish-axi) at it, so its links open
    in the host's browser;
  - lets every sandbox paste images from and copy text to your clipboard
    (sbx's machine-wide clipboard settings; "sbxClipboard": false leaves them
    as they are);
  - connects the sandbox to the cross-session messaging hub (127.0.0.1:${ports.hub});
  - with your consent, asked once, makes your microphone reachable for voice
    dictation (PipeWire TCP on 127.0.0.1:${ports.voice}, no authentication, while the
    hub runs);
  - shows a desktop notification when a session in the sandbox needs you
    (relay on 127.0.0.1:${ports.relay}; off with "notifications": false).

State: ~/.local/state/safe-agent-cli/sbx/ ($XDG_STATE_HOME/safe-agent-cli/sbx).
`);
}

async function main(): Promise<void> {
  const [first] = process.argv.slice(2);
  if (first === '__hub') {
    await runHub(process.argv.slice(3));
    return;
  }

  const args = parseArgs(process.argv.slice(2));
  if (args === 'help') {
    printHelp();
    return;
  }
  // Before the host steps, whose GitHub check is the launch's first other sbx command.
  await ensureSbxDaemon();
  const { copies, userSettings, rtk } = await runHostSteps({
    skipSettingsSchema: args.skipSettingsSchema,
    log,
    projectRoot: sbxProjectRoot(),
    workDir: process.cwd(),
    interactive: Boolean(process.stdin.isTTY),
    stopWithoutTerminal: false,
  });
  const project = resolveProject(userSettings.sbxDockerfile);
  const prepared = await prepareSandbox({
    project,
    userSettings,
    symlinkTargets: copies.map((c) => c.target),
    ...(rtk.kind === 'ready' && { rtkBinary: rtk.binary }),
    skipUpdate: args.skipUpdate,
  });
  if (args.command === 'shell') process.exit(openShell(prepared));
  const exitCode = await launchClaude(prepared, project, args.claudeArgs);
  await afterClaude(prepared);
  process.exit(exitCode);
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    logFatal(e);
    process.exit(1);
  });
}
