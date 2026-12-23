import { spawn, spawnSync } from 'node:child_process';

// Every external command of the lifecycle runs from an argv array (no shell),
// and its exit code is always looked at. Captured commands are asynchronous so
// the probe stage can ask sbx several things at once; commands that need the
// terminal (the Claude session, `docker build` progress, an interactive shell)
// inherit stdio and run synchronously.

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs `cmd` with its output captured. A program that cannot be started yields exit code 127 and the reason as
 * stderr; one still running after `timeoutMs` is killed and yields 124.
 */
export function runCommand(cmd: readonly string[], options: { input?: string; timeoutMs?: number } = {}): Promise<CommandResult> {
  const [program, ...args] = cmd;
  if (program === undefined) throw new Error('runCommand: empty command');
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: CommandResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ exitCode: 124, stdout, stderr: `${program} took too long and was stopped` });
      }, options.timeoutMs);
    }
    child.on('error', (e) => finish({ exitCode: 127, stdout, stderr: `${program}: ${e.message}` }));
    child.on('close', (code, signal) => finish({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr }));
    // A program that exits without reading its input breaks the pipe; its exit code tells what happened.
    child.stdin?.on('error', () => {});
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}

/** Throws with the command's stderr when it failed. */
export function requireOk(result: CommandResult, what: string): void {
  if (result.exitCode !== 0) {
    throw new Error(`${what} failed: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }
}

/** Runs `cmd` and returns its stdout, throwing when it fails. */
export async function runOrThrow(cmd: readonly string[], what: string): Promise<string> {
  const result = await runCommand(cmd);
  requireOk(result, what);
  return result.stdout;
}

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

/** Runs `cmd` attached to the terminal and returns its exit code. */
export function runInherit(cmd: readonly string[]): number {
  const [program, ...args] = cmd;
  if (program === undefined) throw new Error('runInherit: empty command');
  const result = spawnSync(program, args, { stdio: 'inherit' });
  if (result.error) throw new Error(`${program} could not run: ${result.error.message}`);
  return result.status ?? 1;
}
