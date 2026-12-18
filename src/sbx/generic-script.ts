import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// The sbx launcher script (e.g. claude-generic.sh) is pluggable —
// sbx-claude-code-generic must work for every user, and different users may
// point it at different scripts, so nothing about its location, its command
// names or its sandbox naming is assumed. It is run exactly once, as the
// launch command the caller passes after `--`, then `--clone` when the caller
// asked for clone mode, then one `--copy <abs path>` switch per file to copy.
// Supporting those two switches is the whole contract: `--clone` creates the
// sandbox in sbx's clone mode, and `--copy` copies the file's content
// (following symlinks) to the identical absolute path inside the sandbox.
//
// The script is executed directly (not via `bash <script>`), so its own
// shebang decides the interpreter — a bash wrapper and a bun/TS script (e.g.
// claude-generic.ts, run straight from a local checkout) both work as long as
// the file is executable.

export function requireGenericScript(path: string | undefined): string {
  if (!path) {
    throw new Error(
      '--generic-script <path> is required.\n' +
      'sbx-claude-code-generic needs the script that creates and launches the sandbox ' +
      '(e.g. claude-generic.sh). There is no default — pass it explicitly.',
    );
  }
  if (!existsSync(path)) {
    throw new Error(`--generic-script ${path} does not exist.`);
  }
  return path;
}

/** The argv for the generic script: the launch command verbatim, then `--clone`, then one `--copy` per path. */
export function genericScriptArgs(launchCommand: string[], clone: boolean, copyPaths: string[]): string[] {
  return [...launchCommand, ...(clone ? ['--clone'] : []), ...copyPaths.flatMap((p) => ['--copy', p])];
}

/** Runs `<script> <args...>` with inherited stdio (interactive: it may prompt, and it runs Claude Code). */
export function runGenericScript(scriptPath: string, args: string[]): void {
  const result = spawnSync(scriptPath, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  const status = result.status ?? 1;
  if (status !== 0) {
    // The full command line is already in the launch log, before and after the run.
    throw new Error(`${scriptPath} exited with code ${status}`);
  }
}
