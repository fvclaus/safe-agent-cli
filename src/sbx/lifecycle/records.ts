import { homedir } from 'node:os';
import { join } from 'node:path';
import { readJsonFile, stateDir, writeJsonFile } from '../../state-files.js';
import type { SandboxLimits } from './limits.js';

export { readJsonFile, writeJsonFile };

// One JSON file per sandbox and per template, rather than a key in the shared
// state.json: two launches in different projects then never read-modify-write
// the same file and lose each other's update. A malformed file reads as
// missing.

/** What a sandbox is created from. sbx applies all of it at create time only, so a difference needs a recreate. */
export interface SandboxSpec extends SandboxLimits {
  /** sha256 of the Dockerfile the sandbox's template was built from. */
  dockerfileHash: string;
  /** The workspace list `sbx create` was given, in order. */
  mounts: string[];
}

export interface SandboxRecord extends SandboxSpec {
  /** When `claude update` last succeeded inside the sandbox (local ISO 8601). */
  lastClaudeUpdate?: string;
}

export interface TemplateRecord {
  /** sha256 of the Dockerfile the template was built from. */
  dockerfileHash: string;
}

/** `$XDG_STATE_HOME/safe-agent-cli/sbx`, default `~/.local/state/safe-agent-cli/sbx`. */
export function sbxStateDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return stateDir('sbx', env, home);
}

/** The full log of the sandbox's last launch. */
export function launchLogPath(stateDir: string, sandboxName: string): string {
  return join(stateDir, 'launches', `${sandboxName}.log`);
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
