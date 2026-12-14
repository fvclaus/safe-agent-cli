import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// The schemastore settings schema, cached for the installed Claude version.
// schemastore publishes one unversioned schema, so the version is not a
// selector but the trigger: a new Claude version can accept new settings, so
// the schema is fetched again whenever the version differs from the cached
// one. Only the latest entry is kept. The raw fetched schema is stored; the
// overlay is applied after reading, so overlay changes need no refetch.
//
// The cache is disposable: a missing, unreadable or malformed file is a miss.

export function claudeSettingsSchemaCachePath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const xdg = env['XDG_CACHE_HOME']?.trim();
  return join(xdg || join(home, '.cache'), 'safe-agent-cli', 'claude-settings-schema.json');
}

export type ClaudeVersionResult = { version: string } | { unknown: string };

const CLAUDE_VERSION_TIMEOUT_MS = 10_000;

/** Reads the version from `claude --version` output such as `2.1.4 (Claude Code)`. */
export function parseClaudeVersion(output: string): string | undefined {
  return /^(\d+\.\d+\.\d+\S*)/.exec(output.trim())?.[1];
}

export function detectClaudeVersion(): ClaudeVersionResult {
  const result = spawnSync('claude', ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: CLAUDE_VERSION_TIMEOUT_MS,
  });
  if (result.error !== undefined) return { unknown: `claude --version could not run: ${result.error.message}` };
  if (result.status !== 0) return { unknown: `claude --version exited with status ${result.status ?? 'unknown'}` };
  const version = parseClaudeVersion(result.stdout ?? '');
  if (version === undefined) return { unknown: `claude --version printed no version: ${JSON.stringify((result.stdout ?? '').trim())}` };
  return { version };
}

interface CacheEntry {
  claudeVersion: string;
  fetchedAt: string;
  schema: unknown;
}

/** The cached schema when the cache holds one for `claudeVersion`, otherwise undefined. */
export function readCachedSchema(path: string, claudeVersion: string): unknown {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entry = raw as Partial<CacheEntry>;
  if (entry.claudeVersion !== claudeVersion) return undefined;
  if (entry.schema === null || typeof entry.schema !== 'object') return undefined;
  return entry.schema;
}

/**
 * Replaces the cache with `schema` for `claudeVersion`. Written to a temp
 * file and renamed, so a concurrent launch never reads a half-written file.
 */
export function writeCachedSchema(path: string, claudeVersion: string, schema: unknown, now: Date = new Date()): void {
  const entry: CacheEntry = { claudeVersion, fetchedAt: now.toISOString(), schema };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(entry) + '\n', 'utf8');
  renameSync(tmp, path);
}
