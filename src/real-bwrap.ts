import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readSync } from 'node:fs';

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

/** True when `path` is an ELF executable, as bubblewrap is and no script shim is. */
export function isElfBinary(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(ELF_MAGIC.length);
    return readSync(fd, head, 0, head.length, 0) === head.length && head.equals(ELF_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Finds the genuine bubblewrap binary on PATH: the first `bwrap` that is an ELF
 * executable. A bwrap shim, this repo's own or another checkout's, is a script,
 * so it is skipped. Taking a shim for the real bwrap would make it exec a shim
 * that, in turn, looks for the real bwrap on the same PATH: the two would call
 * each other without end, growing their argument lists until memory runs out or
 * the OS argv-length limit is hit.
 */
export function resolveRealBwrap(): string {
  // Bun hands a child the environment the process started with unless env is
  // passed, so a PATH changed since then would otherwise go unseen.
  const out = spawnSync('which', ['-a', 'bwrap'], { encoding: 'utf8', env: process.env }).stdout ?? '';
  const candidates = out.split('\n').map(l => l.trim()).filter(Boolean);
  return candidates.find(isElfBinary) ?? '/usr/bin/bwrap';
}
