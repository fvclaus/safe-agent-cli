import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Log } from '../launch-log.js';
import { installedRtkVersionFailure, isRtkHookInstalled } from '../rtk.js';
import { requireOk, runCommand } from './lifecycle/sbx-cli.js';

// rtk in an sbx sandbox, for both sbx launch paths. A host whose
// ~/.claude/settings.json runs the rtk hook gets rtk in its sandboxes too:
// the host's binary is copied into a plugin folder in the sandbox's home
// (src/rtk-plugin plus bin/rtk), whose bin/ Claude Code puts on the Bash
// tool's PATH, where the rewritten commands (`rtk git status`) find it. The
// hook itself goes into the sandbox's ~/.claude/settings.json, where /hooks
// lists it, running that binary by its path. The host's own hook command is
// not copied: it may run a wrapper script that does not exist in the sandbox.

/** The plugin's files, shipped in this repo; bin/rtk is added in the sandbox. */
const RTK_PLUGIN_DIR = fileURLToPath(new URL('../rtk-plugin', import.meta.url));
const RTK_PLUGIN_FILES = ['.claude-plugin/plugin.json'] as const;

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
  if (command !== undefined) kept.push({ matcher: 'Bash', hooks: [{ type: 'command', command }] });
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
 * Puts the rtk plugin, with the host's `binary` as bin/rtk, into the sandbox's home and returns the plugin's
 * folder there, for CLAUDE_CODE_PLUGIN_DIRS and rtkHookCommand. The binary is copied only when it differs from the sandbox's copy.
 * Returns undefined with a warning when the binary does not run in the sandbox (e.g. built for another OS or
 * CPU); a failed copy throws.
 */
export async function installRtkPlugin(
  sandboxName: string,
  sandboxHome: string,
  binary: string,
  log: Log,
): Promise<string | undefined> {
  const dir = `${sandboxHome}/${SANDBOX_RTK_PLUGIN_DIR}`;
  const sandboxBinary = `${dir}/bin/rtk`;
  // hooks/ held the plugin's own copy of the hook, which would now run it twice.
  requireOk(
    await runCommand(['sbx', 'exec', sandboxName, 'sh', '-c', 'rm -rf "$1/hooks" && mkdir -p "$1/.claude-plugin" "$1/bin"', 'sh', dir]),
    'preparing the rtk plugin folder in the sandbox',
  );
  await Promise.all(
    RTK_PLUGIN_FILES.map(async (file) =>
      requireOk(
        await runCommand(['sbx', 'cp', join(RTK_PLUGIN_DIR, file), `${sandboxName}:${dir}/${file}`]),
        `copying the rtk plugin's ${file} into the sandbox`,
      ),
    ),
  );

  // `sbx cp` keeps the host file's owner and mode: the copy is executable, and the sandbox user, who does not
  // own it, could not chmod it anyway.
  const present = await runCommand(['sbx', 'exec', sandboxName, 'sha256sum', sandboxBinary]);
  if (present.exitCode !== 0 || present.stdout.split(/\s/)[0] !== sha256(binary)) {
    requireOk(await runCommand(['sbx', 'cp', binary, `${sandboxName}:${sandboxBinary}`]), `copying ${binary} into the sandbox`);
  }

  const version = await runCommand(['sbx', 'exec', sandboxName, sandboxBinary, '--version']);
  if (version.exitCode !== 0) {
    log(
      'warning',
      `rtk: ${binary} does not run in the sandbox, which gets no rtk: ${version.stderr.trim() || `exit code ${version.exitCode}`}`,
    );
    return undefined;
  }
  log('ok', `rtk: ${version.stdout.trim()} installed in ${dir}`);
  return dir;
}

/**
 * Writes the rtk hook running `command` into the sandbox's ~/.claude/settings.json, or removes ours when `command`
 * is undefined; leaves the file alone when that changes nothing. A settings.json that is not valid JSON is left
 * alone with a warning.
 */
export async function syncRtkHook(
  sandboxName: string,
  sandboxHome: string,
  command: string | undefined,
  log: Log,
): Promise<void> {
  const path = `${sandboxHome}/.claude/settings.json`;
  const read = await runCommand(['sbx', 'exec', sandboxName, 'sh', '-c', 'cat "$1" 2>/dev/null || true', 'sh', path]);
  requireOk(read, "reading the sandbox's settings.json");
  let existing: Record<string, unknown> = {};
  if (read.stdout.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(read.stdout);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
    } catch (e) {
      log('warning', `rtk: ${path} is not valid JSON, so the rtk hook is not written: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
  }
  const next = withRtkHook(existing, command);
  if (JSON.stringify(next) === JSON.stringify(existing)) return;
  requireOk(
    await runCommand(['sbx', 'exec', '-i', sandboxName, 'sh', '-c', 'cat > "$1"', 'sh', path], {
      input: `${JSON.stringify(next, null, 2)}\n`,
    }),
    "writing the rtk hook into the sandbox's settings.json",
  );
  log('ok', command === undefined ? `rtk: removed the rtk hook from ${path}` : `rtk: PreToolUse hook written to ${path}`);
}
