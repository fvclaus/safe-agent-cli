import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAUNCH_LOG_ENV, LAUNCH_LOG_PLUGIN_DIR, LAUNCH_LOG_PLUGIN_FILES, writeLaunchLogFile } from '../../launch-log.js';
import { sandboxHome } from './sandbox-home.js';
import { requireOk, runCommand } from '../../run-command.js';
import { copyIntoSandbox } from './sbx-cli.js';
import { ok } from './stage-log.js';

// The launch-log mod (src/launch-log-plugin) runs inside the sandbox's Claude
// Code: its files are copied into the sandbox's home on every launch, the log
// is pushed right before `sbx run`, and both paths reach Claude through
// `sbx run -e`.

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
    LAUNCH_LOG_PLUGIN_FILES.map(async (file) =>
      requireOk(
        await runCommand(['sbx', 'cp', join(LAUNCH_LOG_PLUGIN_DIR, file), `${sandboxName}:${pluginDir}/${file}`]),
        `copying the launch-log mod's ${file} into the sandbox`,
      ),
    ),
  );
  ok(`launch-log mod installed in ${pluginDir}`);
}

/** Pushes every line logged so far into the sandbox, where the mod marks the file as shown; lines after this stay in the terminal only. */
export async function pushLaunchLog(sandboxName: string): Promise<void> {
  const { logPath } = await sandboxLaunchLogPaths(sandboxName);
  const tmpDir = mkdtempSync(join(tmpdir(), 'safe-agent-cli-launch-log-'));
  try {
    const local = join(tmpDir, 'launch-log.json');
    writeLaunchLogFile(local);
    await copyIntoSandbox(sandboxName, local, logPath);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** The `sbx run -e` arguments that point the sandbox's Claude at the mod, `otherPluginDirs` and the log. */
export function launchLogEnvArgs({ pluginDir, logPath }: SandboxLaunchLog, otherPluginDirs: readonly string[] = []): string[] {
  return ['-e', `CLAUDE_CODE_PLUGIN_DIRS=${[pluginDir, ...otherPluginDirs].join(':')}`, '-e', `${LAUNCH_LOG_ENV}=${logPath}`];
}
