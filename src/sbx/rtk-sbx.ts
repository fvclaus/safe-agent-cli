import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { Log } from '../launch-log.js';
import { installedRtkVersionFailure, isRtkHookInstalled } from '../rtk.js';
import { requireOk, runCommand } from '../run-command.js';
import { copyIntoSandbox } from './lifecycle/sbx-cli.js';

// rtk in an sbx sandbox, for both sbx launch paths. A host whose
// ~/.claude/settings.json runs the rtk hook gets rtk in its sandboxes too:
// the host's binary is copied into a plugin folder in the sandbox's home
// (src/rtk-plugin plus bin/rtk), whose bin/ Claude Code puts on the Bash
// tool's PATH, where the rewritten commands (`rtk git status`) find it. The
// hook itself goes into the sandbox's ~/.claude/settings.json, where /hooks
// lists it, running that binary by its path. The host's own hook command is
// not copied: it may run a wrapper script that does not exist in the sandbox.

/** The plugin's only file in this repo; bin/rtk is added in the sandbox. */
const RTK_PLUGIN_MANIFEST = fileURLToPath(new URL('../rtk-plugin/.claude-plugin/plugin.json', import.meta.url));

/**
 * The environment of a session with the plugin. rtk looks for its hook in settings.json only, and without one it
 * prints "No hook installed — run `rtk init -g`" into the output of a rewritten command (once a day), which the
 * agent then believes.
 */
export const RTK_PLUGIN_ENV: Readonly<Record<string, string>> = { RTK_SUPPRESS_HOOK_WARNING: '1' };

/** Where the plugin goes, relative to the sandbox's home. */
const SANDBOX_RTK_PLUGIN_DIR = '.claude/safe-agent-cli/rtk-plugin';
const SANDBOX_RTK_BINARY = `${SANDBOX_RTK_PLUGIN_DIR}/bin/rtk`;

/** The settings.json hook command that runs the plugin's rtk, installed in `pluginDir`. */
export function rtkHookCommand(pluginDir: string): string {
  return `"${pluginDir}/bin/rtk" hook claude`;
}

/** The settings.json PreToolUse group whose hook runs `command`. */
export function rtkHookGroup(command: string): { matcher: string; hooks: { type: string; command: string }[] } {
  return { matcher: 'Bash', hooks: [{ type: 'command', command }] };
}

function isOwnRtkHandler(handler: unknown): boolean {
  if (typeof handler !== 'object' || handler === null) return false;
  const command = (handler as Record<string, unknown>)['command'];
  return typeof command === 'string' && command.includes(`/${SANDBOX_RTK_BINARY}"`);
}

/**
 * `settings` with the rtk hook running `command` under PreToolUse/Bash, or without it when `command` is undefined.
 * Every earlier hook of ours (any sandbox home) is removed first, and groups it leaves empty with it; other hooks
 * stay as they are.
 */
export function withRtkHook(settings: Record<string, unknown>, command: string | undefined): Record<string, unknown> {
  const hooks = typeof settings['hooks'] === 'object' && settings['hooks'] !== null && !Array.isArray(settings['hooks'])
    ? { ...(settings['hooks'] as Record<string, unknown>) }
    : {};
  const groups = Array.isArray(hooks['PreToolUse']) ? (hooks['PreToolUse'] as unknown[]) : [];
  const kept = groups.flatMap((group) => {
    if (typeof group !== 'object' || group === null) return [group];
    const handlers = (group as Record<string, unknown>)['hooks'];
    if (!Array.isArray(handlers) || !handlers.some(isOwnRtkHandler)) return [group];
    const rest = handlers.filter((h) => !isOwnRtkHandler(h));
    return rest.length > 0 ? [{ ...(group as Record<string, unknown>), hooks: rest }] : [];
  });
  if (command !== undefined) kept.push(rtkHookGroup(command));
  if (kept.length > 0) hooks['PreToolUse'] = kept;
  else delete hooks['PreToolUse'];
  const next: Record<string, unknown> = { ...settings, hooks };
  if (Object.keys(hooks).length === 0) delete next['hooks'];
  return next;
}

export type HostRtk =
  /** The host runs the rtk hook and has a binary that can go into the sandbox. */
  | { kind: 'ready'; binary: string }
  /** The host does not run the rtk hook. */
  | { kind: 'off' }
  /** The host runs the rtk hook, but its binary cannot go into the sandbox. */
  | { kind: 'unusable'; reason: string };

/** Whether, and which, rtk goes into the sandbox. */
export function hostRtk(home: string = homedir()): HostRtk {
  if (!isRtkHookInstalled(home)) return { kind: 'off' };
  const which = spawnSync('which', ['rtk'], { encoding: 'utf8' });
  if (which.status !== 0 || which.stdout.trim() === '') {
    return { kind: 'unusable', reason: 'the `rtk` binary is not on PATH' };
  }
  const failure = installedRtkVersionFailure();
  if (failure !== undefined) return { kind: 'unusable', reason: failure };
  return { kind: 'ready', binary: realpathSync(which.stdout.trim()) };
}

/** Logs what `rtk` means for the sandbox: nothing, or why it gets none (a warning). */
export function logHostRtk(rtk: HostRtk, log: Log): void {
  if (rtk.kind === 'ready') log('ok', `rtk: ${rtk.binary} goes into the sandbox`);
  else if (rtk.kind === 'off') log('skip', "rtk: the host's ~/.claude/settings.json runs no rtk hook");
  else log('warning', `rtk: the host runs the rtk hook, but the sandbox gets no rtk: ${rtk.reason}`);
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Brings the plugin in $1 up to date with the plugin.json on stdin, then prints what is known of its bin/rtk: the
 * sha256 line and, when it runs, its version. hooks/ held a copy of the hook, which would run it a second time.
 */
const PREPARE_SCRIPT = `
set -e
rm -rf "$1/hooks"
mkdir -p "$1/.claude-plugin" "$1/bin"
cat > "$1/.claude-plugin/plugin.json.new"
mv -f "$1/.claude-plugin/plugin.json.new" "$1/.claude-plugin/plugin.json"
if [ -f "$1/bin/rtk" ]; then
  sha256sum < "$1/bin/rtk" || exit 0
  "$1/bin/rtk" --version || exit 0
fi
`;

/**
 * Puts the rtk plugin, with the host's `binary` as bin/rtk, into the sandbox's home and returns the plugin's
 * folder there, for CLAUDE_CODE_PLUGIN_DIRS and rtkHookCommand. The binary is copied only when it differs from the
 * sandbox's copy, so a launch that finds it current costs one sbx call. Returns undefined with a warning when the
 * binary does not run in the sandbox (e.g. built for another OS or CPU); a failed copy throws.
 */
export async function installRtkPlugin(
  sandboxName: string,
  sandboxHome: string,
  binary: string,
  log: Log,
): Promise<string | undefined> {
  const dir = `${sandboxHome}/${SANDBOX_RTK_PLUGIN_DIR}`;
  const prepared = await runCommand(['sbx', 'exec', '-i', sandboxName, 'sh', '-c', PREPARE_SCRIPT, 'sh', dir], {
    input: readFileSync(RTK_PLUGIN_MANIFEST, 'utf8'),
  });
  requireOk(prepared, 'preparing the rtk plugin in the sandbox');
  const [hashLine = '', ...versionLines] = prepared.stdout.split('\n');
  let version = versionLines.join('\n').trim();
  let failure = prepared.stderr.trim();

  if (hashLine.split(/\s/)[0] !== sha256(binary)) {
    const sandboxBinary = `${dir}/bin/rtk`;
    await copyIntoSandbox(sandboxName, binary, sandboxBinary);
    const run = await runCommand(['sbx', 'exec', sandboxName, sandboxBinary, '--version']);
    version = run.exitCode === 0 ? run.stdout.trim() : '';
    failure = run.stderr.trim() || `exit code ${run.exitCode}`;
  }

  if (version === '') {
    log('warning', `rtk: ${binary} does not run in the sandbox, which gets no rtk: ${failure || 'it prints no version'}`);
    return undefined;
  }
  log('ok', `rtk: ${version} installed in ${dir}`);
  return dir;
}
