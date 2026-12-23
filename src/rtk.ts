import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { ErrorWithFixCommands, type Log } from './launch-log.js';
import { isAncestor } from './safe-chain.js';

// rtk (https://github.com/rtk-ai/rtk) rewrites Bash calls through a PreToolUse
// hook to compress command output. When it's absent or half-installed, Claude
// runs fine but burns tokens all session with nothing to flag it — so users
// who opt in via the `checkRtk` user setting get the checks below instead.
// This module only computes what's wrong; callers (see claude-code.ts) decide
// how to report it and whether to abort the launch.

const RTK_HOOK_COMMAND = 'rtk hook claude';
// A wrapper around `rtk hook claude` that skips the git rewrite inside Claude
// Code worktrees (https://github.com/rtk-ai/rtk/issues/3864). Counts as the rtk
// hook wherever it lives, however it's invoked (e.g. `bash <path>/<name>`).
const RTK_HOOK_WRAPPER = 'rtk-hook-worktree-safe.sh';

function isRtkHookCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed === RTK_HOOK_COMMAND) return true;
  return trimmed.split(/\s+/).some(word => basename(word.replace(/^["']|["']$/g, '')) === RTK_HOOK_WRAPPER);
}

/** True when Claude Code settings contain the PreToolUse hook `rtk init -g` installs, or the rtk-hook-worktree-safe.sh wrapper. */
export function hasRtkHook(settings: unknown): boolean {
  if (typeof settings !== 'object' || settings === null) return false;
  const hooks = (settings as Record<string, unknown>)['hooks'];
  if (typeof hooks !== 'object' || hooks === null) return false;
  const preToolUse = (hooks as Record<string, unknown>)['PreToolUse'];
  if (!Array.isArray(preToolUse)) return false;
  return preToolUse.some(entry => {
    if (typeof entry !== 'object' || entry === null) return false;
    const inner = (entry as Record<string, unknown>)['hooks'];
    return Array.isArray(inner) && inner.some(h =>
      typeof h === 'object' && h !== null &&
      typeof (h as Record<string, unknown>)['command'] === 'string' &&
      isRtkHookCommand((h as Record<string, unknown>)['command'] as string),
    );
  });
}

/** True when ~/.claude/settings.json installs the rtk PreToolUse hook. Malformed or missing settings count as not installed. */
export function isRtkHookInstalled(home: string = homedir()): boolean {
  const settingsPath = join(home, '.claude', 'settings.json');
  if (!existsSync(settingsPath)) return false;
  try {
    return hasRtkHook(JSON.parse(readFileSync(settingsPath, 'utf8')));
  } catch {
    return false;
  }
}

/**
 * Everything wrong with the local rtk install, from the `checkRtk` user
 * setting's point of view. Empty array means rtk is fully initialized.
 */
export function rtkInitializationFailures(home: string = homedir()): string[] {
  const failures: string[] = [];

  const which = spawnSync('which', ['rtk'], { encoding: 'utf8' });
  if (which.status !== 0) {
    failures.push('the `rtk` binary is not on PATH');
  }

  if (!isRtkHookInstalled(home)) {
    failures.push(`no PreToolUse hook "${RTK_HOOK_COMMAND}" (or a ${RTK_HOOK_WRAPPER} wrapper) in ${join(home, '.claude', 'settings.json')}`);
  }

  return failures;
}

// TODO: remove the minimum version check (this block and its calls in
// adapters/claude-code.ts, sbx/host-steps.ts and sbx/rtk-sbx.ts) after 2027-01-15.
// Before 1.2.0, `rtk hook claude` rewrites `git …` to `rtk git …` in Claude
// Code worktrees too, and Claude Code's worktree guard refuses every rewritten
// git command (https://github.com/rtk-ai/rtk/issues/3864).
const RTK_MIN_VERSION: readonly [number, number, number] = [1, 2, 0];
const RTK_UPDATE_COMMAND = 'curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | sh';

/** The first `X.Y.Z` in `rtk --version` output (e.g. `rtk 1.4.0`), or undefined when there is none. */
function parseRtkVersion(output: string): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(version: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    const v = version[i] ?? 0;
    const m = min[i] ?? 0;
    if (v !== m) return v > m;
  }
  return true;
}

/** Why the installed rtk does not satisfy RTK_MIN_VERSION, or undefined when it does. */
export function installedRtkVersionFailure(): string | undefined {
  const result = spawnSync('rtk', ['--version'], { encoding: 'utf8' });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    return 'the `rtk` binary is not on PATH';
  }
  if (result.error !== undefined || result.status !== 0) {
    const reason = result.error?.message ?? (result.stderr.trim() || `exit code ${result.status}`);
    return `\`rtk --version\` failed: ${reason}`;
  }
  const version = parseRtkVersion(result.stdout);
  if (version === undefined) {
    return `cannot read the rtk version from \`rtk --version\` output: ${JSON.stringify(result.stdout.trim())}`;
  }
  if (isVersionAtLeast(version, RTK_MIN_VERSION)) return undefined;
  return `rtk ${version.join('.')} is older than ${RTK_MIN_VERSION.join('.')}, which stops rewriting git commands ` +
    'in Claude Code worktrees (https://github.com/rtk-ai/rtk/issues/3864)';
}

/**
 * For the `checkRtk` user setting: logs an `OK:` line when the installed rtk is at least RTK_MIN_VERSION, and
 * throws with the update command otherwise.
 */
export function verifyRtkVersion(log: Log): void {
  const failure = installedRtkVersionFailure();
  if (failure === undefined) {
    log('ok', `rtk is at least ${RTK_MIN_VERSION.join('.')}`);
    return;
  }
  throw new ErrorWithFixCommands(
    `checkRtk is enabled but ${failure}\n` +
      'Update rtk the way it was installed (https://www.rtk-ai.app/docs/getting-started/installation/), e.g.:',
    [RTK_UPDATE_COMMAND],
  );
}

// rtk stores its history DB, config, and cache under these XDG-style dirs.
// Inside the bwrap sandbox, write access is only granted for paths listed in
// sandbox.filesystem.allowWrite — without an entry here rtk's own writes
// silently fail inside the sandbox.
export const RTK_REQUIRED_WRITE_PATHS = ['~/.local/share/rtk', '~/.cache/rtk', '~/.config/rtk'];

/**
 * Which of RTK_REQUIRED_WRITE_PATHS are covered by neither an exact entry nor
 * an ancestor directory in ~/.claude/settings.json's
 * sandbox.filesystem.allowWrite. Empty array means fully covered.
 */
export function missingRtkWritePaths(home: string = homedir()): string[] {
  const settingsPath = join(home, '.claude', 'settings.json');

  let allowWrite: string[] = [];
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
      const filesystem = ((settings['sandbox'] as Record<string, unknown> | undefined)
        ?.['filesystem'] ?? {}) as Record<string, unknown>;
      if (Array.isArray(filesystem['allowWrite'])) {
        allowWrite = filesystem['allowWrite'] as string[];
      }
    } catch { /* malformed — verifyClaudeSettingsJson already reported it */ }
  }

  const expand = (p: string): string => (p.startsWith('~/') ? join(home, p.slice(2)) : p);
  const isCovered = (target: string): boolean =>
    allowWrite.some(entry => {
      const e = expand(entry).replace(/[/\\]+$/, '');
      return e === target || isAncestor(e, target);
    });

  return RTK_REQUIRED_WRITE_PATHS.filter(p => !isCovered(expand(p)));
}
