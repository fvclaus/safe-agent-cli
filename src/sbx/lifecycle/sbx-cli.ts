import { requireOk, runCommand } from '../../run-command.js';

/**
 * Copies the host file to `dest` in the sandbox, whose folder must exist, and hands it to the sandbox user. `sbx cp`
 * keeps the host's uid and mode, so without that a user with another uid could neither write to the copy nor, when
 * only its owner may, read it.
 */
export async function copyIntoSandbox(sandboxName: string, hostPath: string, dest: string): Promise<void> {
  requireOk(
    await runCommand(['sbx', 'cp', hostPath, `${sandboxName}:${dest}`]),
    `copying ${hostPath} into sandbox ${sandboxName}`,
  );
  requireOk(
    await runCommand(['sbx', 'exec', sandboxName, 'sh', '-c', '[ -O "$1" ] || sudo chown "$(id -u):$(id -g)" "$1"', 'sh', dest]),
    `handing ${dest} to the user of sandbox ${sandboxName}`,
  );
}
