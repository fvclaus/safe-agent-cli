import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// One JSON file per sandbox and per template, rather than a key in the shared
// state.json: two launches in different projects then never read-modify-write
// the same file and lose each other's update. A malformed file reads as
// missing.

export interface SandboxRecord {
  /** sha256 of the Dockerfile the sandbox's template was built from. */
  dockerfileHash: string;
  /** The workspace list `sbx create` was given, in order. sbx binds workspaces at create time only, so a different list needs a recreate. */
  mounts: string[];
  /** When `claude update` last succeeded inside the sandbox (local ISO 8601). */
  lastClaudeUpdate?: string;
}

export interface TemplateRecord {
  /** sha256 of the Dockerfile the template was built from. */
  dockerfileHash: string;
}

/** `$XDG_STATE_HOME/safe-agent-cli/sbx`, default `~/.local/state/safe-agent-cli/sbx`. */
export function sbxStateDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const xdg = env['XDG_STATE_HOME']?.trim();
  return join(xdg || join(home, '.local', 'state'), 'safe-agent-cli', 'sbx');
}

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

function sandboxRecordPath(stateDir: string, sandboxName: string): string {
  return join(stateDir, 'sandboxes', `${sandboxName}.json`);
}

function templateRecordPath(stateDir: string, image: string): string {
  return join(stateDir, 'templates', `${image.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
}

export function readSandboxRecord(stateDir: string, sandboxName: string): SandboxRecord | undefined {
  return readJsonFile<SandboxRecord>(sandboxRecordPath(stateDir, sandboxName));
}

export function writeSandboxRecord(stateDir: string, sandboxName: string, record: SandboxRecord): void {
  writeJsonFile(sandboxRecordPath(stateDir, sandboxName), record);
}

/** Merges `patch` into an existing record; without one (a sandbox kept as it is after a declined recreate) nothing is written. */
export function updateSandboxRecord(stateDir: string, sandboxName: string, patch: Partial<SandboxRecord>): void {
  const existing = readSandboxRecord(stateDir, sandboxName);
  if (existing) writeSandboxRecord(stateDir, sandboxName, { ...existing, ...patch });
}

export function readTemplateRecord(stateDir: string, image: string): TemplateRecord | undefined {
  return readJsonFile<TemplateRecord>(templateRecordPath(stateDir, image));
}

export function writeTemplateRecord(stateDir: string, image: string, record: TemplateRecord): void {
  writeJsonFile(templateRecordPath(stateDir, image), record);
}
