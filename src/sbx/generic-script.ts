import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// The sbx launcher script (e.g. claude-generic.sh) is pluggable —
// sbx-claude-code-generic must work for every user, and different users may
// point it at different scripts, so nothing about its location, its command
// names or its sandbox naming is assumed. It is run exactly once, as the
// launch command the caller passes after `--`, with the approved symlink
// targets appended as `--copy <abs path>` switches. Supporting that switch
// (copy the file to the identical absolute path inside the sandbox) is the
// whole contract.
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

/** The argv for the generic script: the launch command verbatim, then the `--copy` switches. */
export function genericScriptArgs(launchCommand: string[], copyArgs: string[]): string[] {
  return [...launchCommand, ...copyArgs];
}

/** Runs `<script> <args...>` with inherited stdio (interactive: it may prompt, and it runs Claude Code). */
export function runGenericScript(scriptPath: string, args: string[]): void {
  const result = spawnSync(scriptPath, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  const status = result.status ?? 1;
  if (status !== 0) {
    throw new Error(`${scriptPath} ${args.join(' ')} exited with code ${status}`);
  }
}
