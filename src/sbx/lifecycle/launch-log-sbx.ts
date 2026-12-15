import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAUNCH_LOG_ENV, LAUNCH_LOG_PLUGIN_DIR, writeLaunchLogFile } from '../../launch-log.js';
import { sandboxHome } from './sandbox-home.js';
import { requireOk, runCommand } from './sbx-cli.js';
import { ok } from './stage-log.js';

// The launch-log mod (src/launch-log-plugin) runs inside the sandbox's Claude
// Code: its files are copied into the sandbox's home on every launch, the log
// is pushed right before `sbx run`, and both paths reach Claude through
// `sbx run -e`.

/** The mod's files, relative to its plugin folder. */
const PLUGIN_FILES = ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.js', 'hooks/launch-log.js'] as const;

const SANDBOX_DIR = '.claude/safe-agent-cli';

export interface SandboxLaunchLog {
  pluginDir: string;
  logPath: string;
}

export async function sandboxLaunchLogPaths(sandboxName: string): Promise<SandboxLaunchLog> {
  const home = await sandboxHome(sandboxName);
  return { pluginDir: `${home}/${SANDBOX_DIR}/launch-log-plugin`, logPath: `${home}/${SANDBOX_DIR}/launch-log.json` };
}

/** Copies the mod's files into the sandbox. */
export async function installLaunchLogPlugin(sandboxName: string): Promise<void> {
  const { pluginDir } = await sandboxLaunchLogPaths(sandboxName);
  requireOk(
    await runCommand(['sbx', 'exec', sandboxName, 'mkdir', '-p', `${pluginDir}/.claude-plugin`, `${pluginDir}/hooks`]),
    'creating the launch-log mod folder in the sandbox',
  );
  await Promise.all(
    PLUGIN_FILES.map(async (file) =>
      requireOk(
        await runCommand(['sbx', 'cp', join(LAUNCH_LOG_PLUGIN_DIR, file), `${sandboxName}:${pluginDir}/${file}`]),
        `copying the launch-log mod's ${file} into the sandbox`,
      ),
    ),
  );
  ok(`launch-log mod installed in ${pluginDir}`);
}

/** Pushes every line logged so far into the sandbox; lines after this stay in the terminal only. */
export async function pushLaunchLog(sandboxName: string): Promise<void> {
  const { logPath } = await sandboxLaunchLogPaths(sandboxName);
  const tmpDir = mkdtempSync(join(tmpdir(), 'safe-agent-cli-launch-log-'));
  try {
    const local = join(tmpDir, 'launch-log.json');
    writeLaunchLogFile(local);
    requireOk(await runCommand(['sbx', 'cp', local, `${sandboxName}:${logPath}`]), 'copying the launch log into the sandbox');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** The `sbx run -e` arguments that point the sandbox's Claude at the mod and the log. */
export function launchLogEnvArgs({ pluginDir, logPath }: SandboxLaunchLog): string[] {
  return ['-e', `CLAUDE_CODE_PLUGIN_DIRS=${pluginDir}`, '-e', `${LAUNCH_LOG_ENV}=${logPath}`];
}
