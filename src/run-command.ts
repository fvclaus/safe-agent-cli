import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { reportOutput } from './reporting/events.js';

// External commands run from an argv array (no shell), and their exit code is
// always looked at. Commands are asynchronous, so that several can run at once
// and the live progress keeps drawing; only a program that takes over the
// terminal (the Claude session, an interactive shell) runs synchronously.

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  input?: string;
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Runs `cmd` with its output captured. A program that cannot be started yields exit code 127 and the reason as
 * stderr; one still running after `timeoutMs` is killed and yields 124.
 */
export function runCommand(cmd: readonly string[], { input, timeoutMs, cwd, env }: CommandOptions = {}): Promise<CommandResult> {
  const [program, ...args] = cmd;
  if (program === undefined) throw new Error('runCommand: empty command');
  return new Promise((resolve) => {
    const child = spawn(program, args, {
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(cwd !== undefined && { cwd }),
      ...(env !== undefined && { env }),
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: CommandResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ exitCode: 124, stdout, stderr: `${program} took too long and was stopped` });
      }, timeoutMs);
    }
    child.on('error', (e) => finish({ exitCode: 127, stdout, stderr: `${program}: ${e.message}` }));
    child.on('close', (code, signal) => finish({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr }));
    // A program that exits without reading its input breaks the pipe; its exit code tells what happened.
    child.stdin?.on('error', () => {});
    if (input !== undefined) child.stdin?.end(input);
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

/** Runs a long command, reporting its output line by line as it comes, and throws when it fails: the output is then already reported. */
export async function runReported(cmd: readonly string[], what: string): Promise<void> {
  const [program, ...args] = cmd;
  if (program === undefined) throw new Error('runReported: empty command');
  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input }).on('line', (line) => {
        if (line.trim() !== '') reportOutput(line);
      });
    }
    child.on('error', (e) => reject(new Error(`${program} could not run: ${e.message}`)));
    child.on('close', (code) => resolve(code ?? 1));
  });
  if (exitCode !== 0) throw new Error(`${what} failed with exit code ${exitCode}`);
}

/** Runs `cmd` attached to the terminal and returns its exit code. */
export function runInherit(cmd: readonly string[]): number {
  const [program, ...args] = cmd;
  if (program === undefined) throw new Error('runInherit: empty command');
  const result = spawnSync(program, args, { stdio: 'inherit' });
  if (result.error) throw new Error(`${program} could not run: ${result.error.message}`);
  return result.status ?? 1;
}
