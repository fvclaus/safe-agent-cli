import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Machine-local runtime state that is not a single key of state.json: one
// JSON file per entity (so concurrent launches never rewrite each other's
// file), plus the logs and pid files of the background processes.

/** `$XDG_STATE_HOME/safe-agent-cli/<feature>`, default `~/.local/state/safe-agent-cli/<feature>`. */
export function stateDir(feature: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const xdg = env['XDG_STATE_HOME']?.trim();
  return join(xdg || join(home, '.local', 'state'), 'safe-agent-cli', feature);
}

/** The file parsed as JSON; a missing or malformed file reads as undefined. */
export function readJsonFile<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Writes through a temp file and a rename, so a reader never sees half a file. */
export function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}
