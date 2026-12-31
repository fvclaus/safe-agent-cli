import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { localIsoTimestamp, updatedToday } from '../../claude-update.js';
import { CLAUDE_SHARED_DIRS } from './mounts.js';
import { readSandboxRecord, updateSandboxRecord } from './records.js';
import { sandboxHome } from './sandbox-home.js';
import { runCommand } from '../../run-command.js';
import { copyIntoSandbox } from './sbx-cli.js';
import { info, ok, skip, warn } from './stage-log.js';

const LINK_SCRIPT = `
set -u
host_home="$1"; shift
mkdir -p "$HOME/.claude"
for d in "$@"; do
  src="$host_home/.claude/$d"
  dst="$HOME/.claude/$d"
  [ -d "$src" ] || continue
  if [ -d "$dst" ] && [ ! -L "$dst" ]; then
    echo "$dst is a real folder, not linked" >&2
    continue
  fi
  ln -sfn "$src" "$dst"
done
`;

/** The shared folders are mounted at their host path, while Claude reads the sandbox user's ~/.claude: a symlink connects the two. */
export async function linkGlobalConfig(sandboxName: string, home: string): Promise<void> {
  const result = await runCommand(['sbx', 'exec', sandboxName, 'bash', '-c', LINK_SCRIPT, '_', home, ...CLAUDE_SHARED_DIRS]);
  for (const line of result.stderr.split('\n').filter((l) => l.trim())) info(line);
  if (result.exitCode !== 0) {
    warn('could not link the global Claude config; the sandbox runs without it');
    return;
  }
  ok(`linked ~/.claude/{${CLAUDE_SHARED_DIRS.join(',')}}`);
}

/** The host's keybindings.json (symlinks resolved), null when absent, or the parse error: a broken file never lands in the sandbox. */
export function readHostKeybindings(home: string): { hostPath: string } | { error: string } | null {
  const path = join(home, '.claude', 'keybindings.json');
  if (!existsSync(path)) return null;
  try {
    const hostPath = realpathSync(path);
    JSON.parse(readFileSync(hostPath, 'utf8'));
    return { hostPath };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** Overwrites the sandbox's ~/.claude/keybindings.json with the host's. */
export async function applyKeybindings(sandboxName: string, home: string): Promise<void> {
  const host = readHostKeybindings(home);
  if (host === null) return;
  if ('error' in host) {
    warn(`the host's keybindings.json is not valid JSON, not copied: ${host.error}`);
    return;
  }
  const sandboxHomeDir = await sandboxHome(sandboxName);
  try {
    await copyIntoSandbox(sandboxName, host.hostPath, `${sandboxHomeDir}/.claude/keybindings.json`);
  } catch (e) {
    warn(`could not copy keybindings.json into the sandbox: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  ok('copied keybindings.json');
}

/**
 * The image's Claude Code is only as new as its last build, so `claude update`
 * runs inside the sandbox at most once per local calendar day. A failure
 * warns and stays due.
 */
export async function updateClaudeInSandbox(stateDir: string, sandboxName: string, now: Date = new Date()): Promise<void> {
  if (updatedToday(readSandboxRecord(stateDir, sandboxName)?.lastClaudeUpdate, now)) {
    skip('claude update (already ran today in this sandbox)');
    return;
  }
  const result = await runCommand(['sbx', 'exec', sandboxName, 'claude', 'update']);
  const output = `${result.stdout}${result.stderr}`.trim();
  for (const line of output.split('\n').filter((l) => l.trim())) info(line);
  if (result.exitCode !== 0) {
    warn(`claude update failed in the sandbox (exit code ${result.exitCode}); continuing with the installed version`);
    return;
  }
  updateSandboxRecord(stateDir, sandboxName, { lastClaudeUpdate: localIsoTimestamp(now) });
}
