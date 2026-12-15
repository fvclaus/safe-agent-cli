import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { sandboxHome } from './sandbox-home.js';
import { requireOk, runCommand } from './sbx-cli.js';
import { ok } from './stage-log.js';

// Two kinds of host files are copied into the sandbox on every launch, one
// way, and a failure stops the launch (they were asked for explicitly):
//  - approved project symlink targets, to the identical absolute path, since
//    the project is mounted at its host path and the link names that path;
//  - sbxCopyFiles entries, `~/...` on the host to `~/...` in the sandbox,
//    since a command like `node ~/shared-work/claude/statusline.ts` expands
//    `~` to the sandbox user's home there.

export interface HomeCopy {
  /** Path below the home folder, the same on the host and in the sandbox. */
  rel: string;
  /** The real host file (symlinks resolved). */
  hostPath: string;
}

/** Validates the sbxCopyFiles entries against the host: each must be a regular file inside the home folder. */
export function resolveHomeCopies(specs: readonly string[], home: string = homedir()): HomeCopy[] {
  return specs.map((spec) => {
    const rel = posix.normalize(spec.slice(2));
    if (!spec.startsWith('~/') || rel === '.' || rel === '..' || rel.startsWith('../')) {
      throw new Error(`sbxCopyFiles: ${spec} must name a file inside the home folder, starting with ~/`);
    }
    const hostPath = join(home, rel);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(hostPath);
    } catch {
      throw new Error(`sbxCopyFiles: ${spec} does not exist on the host (${hostPath})`);
    }
    if (stat.isDirectory()) throw new Error(`sbxCopyFiles: ${spec} is a folder; only files can be copied`);
    if (!stat.isFile()) throw new Error(`sbxCopyFiles: ${spec} is not a regular file`);
    return { rel, hostPath: realpathSync(hostPath) };
  });
}

/** Copies one host file to `dest` in the sandbox. Its folder is created as root (an absolute host path need not be anywhere the sandbox user may write), then handed to the sandbox user. */
async function pushFile(sandboxName: string, hostPath: string, dest: string): Promise<void> {
  const dir = dirname(dest);
  requireOk(
    await runCommand([
      'sbx', 'exec', sandboxName, 'bash', '-c',
      'mkdir -p "$1" 2>/dev/null || { sudo mkdir -p "$1" && sudo chown "$(id -u):$(id -g)" "$1"; }',
      '_', dir,
    ]),
    `creating ${dir} in sandbox ${sandboxName}`,
  );
  requireOk(await runCommand(['sbx', 'cp', realpathSync(hostPath), `${sandboxName}:${dest}`]), `copying ${hostPath} into sandbox ${sandboxName}`);
}

export async function copySymlinkTargets(sandboxName: string, targets: readonly string[]): Promise<void> {
  for (const target of targets) await pushFile(sandboxName, target, target);
  ok(`copied ${targets.length} symlink target(s): ${targets.join(', ')}`);
}

export async function copyHomeFiles(sandboxName: string, files: readonly HomeCopy[]): Promise<void> {
  const home = await sandboxHome(sandboxName);
  for (const { rel, hostPath } of files) await pushFile(sandboxName, hostPath, `${home}/${rel}`);
  ok(`copied ${files.length} sbxCopyFiles entr${files.length === 1 ? 'y' : 'ies'}: ${files.map((f) => `~/${f.rel}`).join(', ')}`);
}
