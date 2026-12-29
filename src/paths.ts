import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';

/** `path` relative to `dir` when it lies strictly inside it, otherwise undefined. */
function inside(dir: string, path: string): string | undefined {
  const rel = relative(dir, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : undefined;
}

/** Whether `path` is `dir` or lies inside it. */
export function isWithin(path: string, dir: string): boolean {
  return relative(dir, path) === '' || inside(dir, path) !== undefined;
}

/** `path` with its symlinks resolved, or unchanged when it does not exist. */
export function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** `~/…` for a path inside the home dir. */
export function tildePath(path: string, home: string = homedir()): string {
  const inHome = inside(home, path);
  return inHome !== undefined ? `~/${inHome}` : path;
}

/** Shortens a path for display: relative to the project root inside it, `~/…` inside the home dir. */
export function displayPath(path: string, projectRoot: string, home: string = homedir()): string {
  return inside(projectRoot, path) ?? tildePath(path, home);
}
