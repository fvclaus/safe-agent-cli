import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import ajvFormats from 'ajv-formats';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  claudeSettingsSchemaCachePath,
  detectClaudeVersion,
  readCachedSchema,
  writeCachedSchema,
  type ClaudeVersionResult,
} from './claude-settings-schema-cache.js';
import { applySchemaOverlay } from './claude-settings-schema-overlay.js';
import type { Log } from './launch-log.js';

// Claude Code silently ignores a settings file it can't parse, and silently
// drops keys or values its schema doesn't accept — so a typo in a sandbox or
// permission rule just quietly disappears. Every launch path checks the
// user-authored settings files up front: syntax always, and shape against the
// schemastore schema unless --skip-settings-schema is passed. The schema is
// cached for the installed Claude version (see claude-settings-schema-cache.ts)
// and fetched again once that version changes; when the version can't be
// determined it is fetched live, bypassing the cache. A failed fetch is as
// fatal as a violation, since "strict" means "don't launch unvalidated".

export const CLAUDE_SETTINGS_SCHEMA_URL = 'https://json.schemastore.org/claude-code-settings.json';
const SCHEMA_FETCH_TIMEOUT_MS = 5000;

export const SKIP_SETTINGS_SCHEMA_FLAG = '--skip-settings-schema';

export type SchemaFetcher = () => Promise<unknown>;

export async function fetchClaudeSettingsSchema(): Promise<unknown> {
  const res = await fetch(CLAUDE_SETTINGS_SCHEMA_URL, { signal: AbortSignal.timeout(SCHEMA_FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  return res.json();
}

/** The user, project and local settings.json files Claude Code merges at launch. */
export function claudeSettingsPaths(home = homedir(), project = process.cwd()): string[] {
  return [
    join(home, '.claude', 'settings.json'),
    join(project, '.claude', 'settings.json'),
    join(project, '.claude', 'settings.local.json'),
  ];
}

export interface ValidateOptions {
  skipSchema: boolean;
  /** Called only when the schema is needed. */
  claudeVersion: () => ClaudeVersionResult | Promise<ClaudeVersionResult>;
  cachePath: string;
  fetchSchema?: SchemaFetcher;
}

/** Where the schema the files were validated against came from. */
export type SchemaSource =
  | { kind: 'cached'; claudeVersion: string }
  | { kind: 'fetched'; claudeVersion: string }
  | { kind: 'live' };

export interface ValidationResult {
  /** One message per problem; empty means everything passed. */
  errors: string[];
  /** Problems that don't stop the launch, e.g. a cache that couldn't be written. */
  warnings: string[];
  /** Why the cache was bypassed, when the Claude version couldn't be determined. */
  claudeVersionUnknown?: string;
  /** Set once a schema was obtained, i.e. unless the schema step was skipped or never reached. */
  schemaSource?: SchemaSource;
}

export function compileSettingsValidator(schema: object): ValidateFunction {
  // strict: false — schemastore schemas use annotation keywords ajv's strict
  // mode rejects; allErrors so one launch reports every problem at once.
  const ajv = new Ajv({ strict: false, allErrors: true });
  // ajv-formats is CommonJS; under NodeNext the default import is the whole
  // module, whose `default` property is the plugin function.
  ajvFormats.default(ajv);
  return ajv.compile(schema);
}

function formatSchemaError(path: string, e: ErrorObject): string {
  const where = e.instancePath === '' ? '/' : e.instancePath;
  const detail = e.keyword === 'additionalProperties'
    ? `${e.message}: "${String(e.params['additionalProperty'])}"`
    : e.message ?? e.keyword;
  return `${path}: ${where} ${detail}`;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Checks each existing file in `paths` (missing files are skipped). The
 * schema comes from the cache when it holds one for the installed Claude
 * version that still compiles; otherwise it is fetched, and cached only once
 * it compiles, so an unusable response is never kept.
 */
export async function validateClaudeSettingsFiles(paths: string[], options: ValidateOptions): Promise<ValidationResult> {
  const result: ValidationResult = { errors: [], warnings: [] };
  const parsed: Array<{ path: string; value: unknown }> = [];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      parsed.push({ path, value: JSON.parse(readFileSync(path, 'utf8')) });
    } catch (e) {
      result.errors.push(`${path} contains invalid JSON: ${message(e)}`);
    }
  }
  if (options.skipSchema || parsed.length === 0) return result;

  const versionResult = await options.claudeVersion();
  const claudeVersion = 'version' in versionResult ? versionResult.version : undefined;
  if ('unknown' in versionResult) result.claudeVersionUnknown = versionResult.unknown;

  let validate: ValidateFunction | undefined;
  if (claudeVersion !== undefined) {
    const cached = readCachedSchema(options.cachePath, claudeVersion);
    if (cached !== undefined) {
      try {
        validate = compileSettingsValidator(applySchemaOverlay(cached));
        result.schemaSource = { kind: 'cached', claudeVersion };
      } catch {
        // A cached schema the current overlay can't patch is a miss.
      }
    }
  }

  if (validate === undefined) {
    let schema: unknown;
    try {
      schema = await (options.fetchSchema ?? fetchClaudeSettingsSchema)();
    } catch (e) {
      result.errors.push(
        `could not fetch the settings schema from ${CLAUDE_SETTINGS_SCHEMA_URL}: ` +
          `${message(e)} (pass ${SKIP_SETTINGS_SCHEMA_FLAG} to launch without it)`,
      );
      return result;
    }
    try {
      validate = compileSettingsValidator(applySchemaOverlay(schema));
    } catch (e) {
      result.errors.push(`${message(e)} (pass ${SKIP_SETTINGS_SCHEMA_FLAG} to launch without it)`);
      return result;
    }
    if (claudeVersion === undefined) {
      result.schemaSource = { kind: 'live' };
    } else {
      result.schemaSource = { kind: 'fetched', claudeVersion };
      try {
        writeCachedSchema(options.cachePath, claudeVersion, schema);
      } catch (e) {
        result.warnings.push(
          `could not cache the settings schema in ${options.cachePath}: ${message(e)} (it will be fetched again next launch)`,
        );
      }
    }
  }

  for (const { path, value } of parsed) {
    if (validate(value)) continue;
    for (const e of validate.errors ?? []) result.errors.push(formatSchemaError(path, e));
  }
  return result;
}

function describeSchemaSource(source: SchemaSource | undefined): string {
  switch (source?.kind) {
    case 'cached':
      return ` (cached for Claude ${source.claudeVersion})`;
    case 'fetched':
      return ` (fetched for Claude ${source.claudeVersion})`;
    case 'live':
      return ' (fetched live, Claude version unknown)';
    case undefined:
      return '';
  }
}

/** Validates the settings files and logs the outcome; throws when the launch must stop. */
export async function verifyClaudeSettings(
  paths: string[],
  skipSchema: boolean,
  log: Log,
): Promise<void> {
  const result = await validateClaudeSettingsFiles(paths, {
    skipSchema,
    claudeVersion: detectClaudeVersion,
    cachePath: claudeSettingsSchemaCachePath(),
  });
  if (result.claudeVersionUnknown !== undefined) {
    log('info', `${result.claudeVersionUnknown} — fetching the settings schema without the cache`);
  }
  for (const w of result.warnings) log('warning', w);
  if (result.errors.length === 0) {
    log(
      'ok',
      (skipSchema
        ? `settings JSON syntax valid (schema check skipped via ${SKIP_SETTINGS_SCHEMA_FLAG})`
        : `settings valid against schema${describeSchemaSource(result.schemaSource)}`),
    );
    return;
  }
  throw new Error(
    [
      ...result.errors,
      'Claude Code silently ignores malformed settings — fix them before launching.',
      ...(skipSchema ? [] : [`To launch anyway, skip the schema check (${SKIP_SETTINGS_SCHEMA_FLAG}); syntax is still checked.`]),
    ].join('\n'),
  );
}
