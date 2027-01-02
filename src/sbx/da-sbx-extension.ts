import { join, relative, sep, isAbsolute } from 'node:path';
import {
  ErrorWithFixCommands,
  LAUNCH_LOG_PLUGIN_DIR,
  LAUNCH_LOG_PLUGIN_FILES,
  serializeLaunchLog,
  type LaunchLogEntry,
  type Log,
} from '../launch-log.js';
import type { LaunchLogLevel } from '../reporting/events.js';
import { LEVEL_LABELS } from '../reporting/plain.js';
import { verifyGithubToken } from './github-secret.js';
import { runHostSteps } from './host-steps.js';
import { ensureLavishPort } from './lavish-port.js';
import { collectRtkGain } from './rtk-gain.js';
import { hostRtk, installRtkPlugin, RTK_PLUGIN_ENV, rtkHookCommand, rtkHookGroup, type HostRtk } from './rtk-sbx.js';
import { requireOk, runCommand } from '../run-command.js';

// safe-agent-cli as an extension of claude-sbx.
//
// Two launchers run Claude Code in an sbx sandbox, and only one is extensible:
//
// - claude-sbx is Developer Akademie's launcher. It lives in another repo,
//   https://github.com/Developer-Akademie-GmbH/infrastructure (internal), in
//   the sbx/ folder (entry point claude-generic.ts, contract
//   src/extension.ts). Several people use it, so what only one of them wants
//   goes into that person's extension instead of the launcher.
// - sbx-claude-code (src/commands/sbx-claude-code.ts) is this repo's own
//   launcher. It neither needs claude-sbx nor loads this file. It has no
//   extension mechanism on purpose: it has a single user, so whatever is
//   missing is changed in the launcher itself.
//
// This file is the first launcher's plug-in, not an extension point of this
// repo. It gives a claude-sbx launch what sbx-claude-code does on its own:
// the host steps (host-steps.ts), the launch-log mod, rtk and Lavish.
//
// claude-sbx loads the module named by "extension" in
// ~/.config/da-sbx/config.json and calls four functions of it, in this order:
//   prepare       on the host, before the sandbox is touched: the host steps;
//                 returns the files to copy into the sandbox
//   sandboxSetup  sandbox running: the GitHub token check, rtk and the Lavish
//                 port; returns settings for the sandbox's settings.json
//   beforeLaunch  right before Claude starts: writes the launch log
//   afterSession  Claude has exited: collects the rtk statistics
// `claude-sbx shell` calls sandboxSetup only. One of the first three that
// throws stops the launch. claude-sbx owns the sandbox (name, image, clone
// mode, mounts) and starts Claude in the project root, so the host steps write
// the project root's CLAUDE.local.md and .claude/settings.local.json.
//
// Without a terminal (a worker the orchestrator starts) every question the
// host steps would ask stops the launch, naming the fix: launch once from a
// terminal in that folder.
//
// claude-sbx redraws its live progress on a timer, over anything else on the
// terminal. Every question therefore runs inside ctx.prompt, which stops the
// drawing and holds log lines back until the question is answered. A claude-sbx
// without ctx.prompt draws over the question unless CLAUDE_SBX_PLAIN_LOG=1.
//
// rtk: when the host runs the rtk hook, sandboxSetup puts the rtk plugin with
// the host's binary into the sandbox's home, loads it alongside the mod and
// returns the hook for the sandbox's settings.json — see rtk-sbx.ts.
// sandboxSetup and afterSession add what that rtk recorded to the host's
// `rtk gain` — see rtk-gain.ts.
//
// Lavish: sandboxSetup publishes the sandbox's Lavish port and returns the
// environment that makes Lavish use it — see lavish-port.ts.
//
// The launch-log mod (src/launch-log-plugin) reaches the sandbox as copied
// files at their host path and is loaded through CLAUDE_CODE_PLUGIN_DIRS in
// the sandbox's settings; the log, everything claude-sbx and this extension
// logged, is written right before Claude starts to the path the mod reads when
// SAFE_AGENT_CLI_LAUNCH_LOG is not set.
//
// The types are claude-sbx's extension contract, copied: it publishes none
// (its LaunchLogEntry is LauncherLogEntry here, beside this tool's own).

export type ExtensionCommand = 'run' | 'clone' | 'shell';
export type ExtensionPoint = 'prepare' | 'sandboxSetup' | 'beforeLaunch' | 'afterSession';

export interface MountInfo { hostPath: string; sandboxPath: string; readOnly: boolean }

export interface LauncherLogEntry {
  level: 'info' | 'warning';
  /** The line as printed, with its [stage/step] prefix but without the >> / !! marker and without color codes. */
  text: string;
}

export interface ExtensionContext {
  command: ExtensionCommand;
  cwd: string;
  projectRoot: string;
  sandboxName: string;
  image: string;
  cloneMode: boolean;
  interactive: boolean; // stdin and stdout are a terminal
  mounts: MountInfo[];
  log: (message: string) => void; // >> [<stage>/<step>] message
  warn: (message: string) => void; // !! [<stage>/<step>] WARNING: message (yellow)
  step: (name: string, body: () => Promise<void>) => Promise<void>;
  /** Pauses the live progress and holds log lines back while `body` asks one question; missing in older versions. */
  prompt?: <T>(body: () => Promise<T>) => Promise<T>;
}

interface RunningSandbox { sandboxHome: string }

export type PrepareContext = ExtensionContext;
export interface PrepareResult { copyFiles?: string[] }

export interface SandboxSetupContext extends ExtensionContext, RunningSandbox { sandboxProjectRoot: string }
export interface SandboxSetupResult { settings?: Record<string, unknown> }

export interface BeforeLaunchContext extends ExtensionContext, RunningSandbox { launchLog: LauncherLogEntry[] }
export interface AfterSessionContext extends ExtensionContext, RunningSandbox { exitCode: number }

export interface Extension {
  prepare?: (ctx: PrepareContext) => Promise<PrepareResult | undefined>;
  sandboxSetup?: (ctx: SandboxSetupContext) => Promise<SandboxSetupResult | undefined>;
  beforeLaunch?: (ctx: BeforeLaunchContext) => Promise<void>;
  afterSession?: (ctx: AfterSessionContext) => Promise<void>;
}

/** Where the mod looks for the log when SAFE_AGENT_CLI_LAUNCH_LOG is not set, relative to the sandbox's home. */
const SANDBOX_LAUNCH_LOG_DIR = '.claude/safe-agent-cli';
const SANDBOX_LAUNCH_LOG_FILE = 'launch-log.json';

/**
 * A `Log` writing through claude-sbx's log: a warning through `warn`, every other level through `log` with its
 * label (`OK: …`), so the terminal and the launch log keep it.
 */
export function extensionLog(ctx: Pick<ExtensionContext, 'log' | 'warn'>): Log {
  return (level, msg) => {
    for (const line of msg.split('\n')) {
      if (line.trim() === '') continue;
      if (level === 'warning') ctx.warn(line);
      else if (level === 'info') ctx.log(line);
      else ctx.log(`${LEVEL_LABELS[level]} ${line}`);
    }
  };
}

const LABELED = /^(\[[^\]]*\]) (OK|INFO|WARNING|ERROR|SKIP): (.*)$/s;

const LEVEL_BY_LABEL: Readonly<Record<string, LaunchLogLevel>> = {
  OK: 'ok',
  INFO: 'info',
  WARNING: 'warning',
  ERROR: 'error',
  SKIP: 'skip',
};

/** claude-sbx's log line as a launch-log entry: the label moves in front of the `[stage/step]` prefix. */
export function launchLogEntry(line: LauncherLogEntry): LaunchLogEntry {
  const match = LABELED.exec(line.text);
  if (match !== null) {
    const [, prefix, label, rest] = match as unknown as [string, string, string, string];
    const level = LEVEL_BY_LABEL[label] ?? 'info';
    return { level, text: `${LEVEL_LABELS[level]} ${prefix} ${rest}` };
  }
  const level = line.level === 'warning' ? 'warning' : 'info';
  return { level, text: `${LEVEL_LABELS[level]} ${line.text}` };
}

function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** The mod's files, at their host paths. */
export function launchLogPluginFiles(): string[] {
  return LAUNCH_LOG_PLUGIN_FILES.map((file) => join(LAUNCH_LOG_PLUGIN_DIR, file));
}

/**
 * The files claude-sbx must copy in: claude-sbx refuses a file inside a mounted folder. One mounted at its host
 * path is already where it is needed and is left out; one mounted elsewhere would be missing at its host path
 * and stops the launch. In clone mode the project's mount is the read-only source, and files inside the project
 * go into the clone.
 */
export function filesToCopy(
  files: string[],
  ctx: Pick<ExtensionContext, 'mounts' | 'projectRoot' | 'cloneMode'>,
  log: Log,
): string[] {
  const mounts = ctx.cloneMode
    ? ctx.mounts.filter((m) => m.hostPath !== ctx.projectRoot)
    : [...ctx.mounts, { hostPath: ctx.projectRoot, sandboxPath: ctx.projectRoot, readOnly: false }];
  const misplaced: string[] = [];
  const copies = files.filter((file) => {
    const mount = mounts.find((m) => isInside(file, m.hostPath));
    if (mount === undefined) return true;
    if (mount.sandboxPath === mount.hostPath) {
      log('skip', `not copying ${file}: the sandbox mounts ${mount.hostPath} at the same path`);
    } else {
      misplaced.push(`${file}: the sandbox mounts ${mount.hostPath} at ${mount.sandboxPath}, so the file is missing at its host path there`);
    }
    return false;
  });
  if (misplaced.length > 0) throw new Error(misplaced.join('\n'));
  return [...new Set(copies)];
}

/** claude-sbx shows only an error's message: a fix command goes into it, one indented line each. */
export function withFixCommandsInMessage(e: unknown): unknown {
  if (!(e instanceof ErrorWithFixCommands)) return e;
  return new Error([e.message, ...e.commands.map((command) => `  ${command}`)].join('\n'));
}

export async function prepare(ctx: PrepareContext): Promise<PrepareResult> {
  const log = extensionLog(ctx);
  try {
    const { copyPaths } = await runHostSteps({
      skipSettingsSchema: false,
      log,
      projectRoot: ctx.projectRoot,
      workDir: ctx.projectRoot,
      interactive: ctx.interactive,
      stopWithoutTerminal: true,
      ...(ctx.prompt !== undefined && { withTerminal: ctx.prompt }),
      clone: ctx.cloneMode,
    });
    return { copyFiles: filesToCopy([...copyPaths, ...launchLogPluginFiles()], ctx, log) };
  } catch (e) {
    throw withFixCommandsInMessage(e);
  }
}

/**
 * Stops when GitHub rejects the sandbox's token (see github-secret.ts). Then publishes the Lavish port (see
 * lavish-port.ts), loads the launch-log mod and, when the host runs the rtk hook,
 * installs the rtk plugin (see rtk-sbx.ts) and loads it too, with its hook. claude-sbx merges the settings into the
 * sandbox's settings.json: the hook is added next to the ones already there, once, and removed by the first launch
 * that does not return it. `prepare` already logged why rtk stays out; `claude-sbx shell` calls only this point and
 * ignores the settings.
 */
export async function sandboxSetup(ctx: SandboxSetupContext): Promise<SandboxSetupResult> {
  try {
    await verifyGithubToken(ctx.sandboxName, extensionLog(ctx));
  } catch (e) {
    throw withFixCommandsInMessage(e);
  }
  const rtk = hostRtk();
  const [{ settings }, lavish] = await Promise.all([
    setUpSandbox(ctx, rtk),
    ensureLavishPort(ctx.sandboxName, extensionLog(ctx)),
    rtk.kind === 'ready' ? collectRtkGain(ctx.sandboxName, 'launch', extensionLog(ctx)) : undefined,
  ]);
  return { settings: { ...settings, env: { ...settings.env, ...lavish } } };
}

interface PluginSettings {
  env: Record<string, string>;
  hooks?: Record<string, unknown>;
}

/** The mod's and, for a ready host rtk, the rtk plugin's part of sandboxSetup. */
export async function setUpSandbox(ctx: SandboxSetupContext, rtk: HostRtk): Promise<{ settings: PluginSettings }> {
  const rtkPluginDir = rtk.kind === 'ready'
    ? await installRtkPlugin(ctx.sandboxName, ctx.sandboxHome, rtk.binary, extensionLog(ctx))
    : undefined;
  if (rtkPluginDir === undefined) return { settings: { env: { CLAUDE_CODE_PLUGIN_DIRS: LAUNCH_LOG_PLUGIN_DIR } } };
  return {
    settings: {
      env: { CLAUDE_CODE_PLUGIN_DIRS: `${LAUNCH_LOG_PLUGIN_DIR}:${rtkPluginDir}`, ...RTK_PLUGIN_ENV },
      hooks: { PreToolUse: [rtkHookGroup(rtkHookCommand(rtkPluginDir))] },
    },
  };
}

/** Writes claude-sbx's launch log where the mod reads it. */
export async function beforeLaunch(ctx: BeforeLaunchContext): Promise<void> {
  const dir = `${ctx.sandboxHome}/${SANDBOX_LAUNCH_LOG_DIR}`;
  requireOk(
    await runCommand(
      ['sbx', 'exec', '-i', ctx.sandboxName, 'sh', '-c', 'mkdir -p "$1" && cat > "$2"', 'sh', dir, `${dir}/${SANDBOX_LAUNCH_LOG_FILE}`],
      { input: serializeLaunchLog(ctx.launchLog.map(launchLogEntry)) },
    ),
    'writing the launch log into the sandbox',
  );
}

/** Adds the session's rtk statistics to the host's. A throw would replace Claude's exit code; collectRtkGain never does. */
export async function afterSession(ctx: AfterSessionContext): Promise<void> {
  if (hostRtk().kind === 'ready') await collectRtkGain(ctx.sandboxName, 'exit', extensionLog(ctx));
}
