import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claudeSettingsSchemaCachePath,
  parseClaudeVersion,
  readCachedSchema,
  writeCachedSchema,
  type ClaudeVersionResult,
} from '../src/claude-settings-schema-cache.js';
import {
  validateClaudeSettingsFiles,
  type SchemaFetcher,
  type ValidateOptions,
} from '../src/claude-settings-validation.js';

// A copy of https://json.schemastore.org/claude-code-settings.json, checked in
// so these tests run offline against the real schema. Refresh it by hand.
const schema: unknown = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures', 'claude-code-settings.schema.json'), 'utf8'),
);

let dir: string;
let cachePath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'settings-'));
  cachePath = join(dir, 'cache', 'claude-settings-schema.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeFiles(files: Record<string, string>): string[] {
  return Object.entries(files).map(([name, content]) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  });
}

function countingFetcher(result: unknown = schema): { fetchSchema: SchemaFetcher; calls: () => number } {
  let calls = 0;
  return {
    fetchSchema: async () => {
      calls++;
      return result;
    },
    calls: () => calls,
  };
}

function version(v: string): () => ClaudeVersionResult {
  return () => ({ version: v });
}

function options(overrides: Partial<ValidateOptions> = {}): ValidateOptions {
  return { skipSchema: false, claudeVersion: version('2.1.4'), cachePath, fetchSchema: countingFetcher().fetchSchema, ...overrides };
}

describe('validateClaudeSettingsFiles', () => {
  test('a valid settings file passes', async () => {
    const paths = writeFiles({
      'settings.json': JSON.stringify({ sandbox: { enabled: true }, permissions: { allow: ['Bash(ls:*)'] } }),
    });
    expect((await validateClaudeSettingsFiles(paths, options())).errors).toEqual([]);
  });

  test('reports an unknown nested key with its file and JSON path', async () => {
    const paths = writeFiles({ 'settings.json': JSON.stringify({ sandbox: { enabeld: true } }) });
    const { errors } = await validateClaudeSettingsFiles(paths, options());
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(paths[0]!);
    expect(errors[0]).toContain('/sandbox');
    expect(errors[0]).toContain('"enabeld"');
  });

  test('reports a wrong value type', async () => {
    const paths = writeFiles({ 'settings.json': JSON.stringify({ sandbox: { enabled: 'yes' } }) });
    const { errors } = await validateClaudeSettingsFiles(paths, options());
    expect(errors.some(e => e.includes('/sandbox/enabled'))).toBe(true);
  });

  test('a partial settings-sbx.json declaring only hooks passes', async () => {
    const paths = writeFiles({
      'settings-sbx.json': JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'curl -s http://host.docker.internal:9999/' }] }] },
      }),
    });
    expect((await validateClaudeSettingsFiles(paths, options())).errors).toEqual([]);
  });

  test('reports invalid JSON without fetching the schema when every file is broken', async () => {
    const paths = writeFiles({ 'settings.json': '{ not json' });
    const fetcher = countingFetcher();
    let versionCalls = 0;
    const { errors } = await validateClaudeSettingsFiles(paths, options({
      fetchSchema: fetcher.fetchSchema,
      claudeVersion: () => {
        versionCalls++;
        return { version: '2.1.4' };
      },
    }));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('invalid JSON');
    expect(fetcher.calls()).toBe(0);
    expect(versionCalls).toBe(0);
  });

  test('a failed schema fetch is an error', async () => {
    const paths = writeFiles({ 'settings.json': JSON.stringify({}) });
    const { errors } = await validateClaudeSettingsFiles(paths, options({
      fetchSchema: async () => {
        throw new Error('Bad Gateway');
      },
    }));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('could not fetch the settings schema');
    expect(errors[0]).toContain('--skip-settings-schema');
    expect(existsSync(cachePath)).toBe(false);
  });

  test('skipSchema never checks the version, fetches or caches, but still checks syntax', async () => {
    const paths = writeFiles({ 'a.json': JSON.stringify({ sandbox: { enabeld: true } }), 'b.json': '{ not json' });
    const fetcher = countingFetcher();
    let versionCalls = 0;
    const result = await validateClaudeSettingsFiles(paths, options({
      skipSchema: true,
      fetchSchema: fetcher.fetchSchema,
      claudeVersion: () => {
        versionCalls++;
        return { version: '2.1.4' };
      },
    }));
    expect(fetcher.calls()).toBe(0);
    expect(versionCalls).toBe(0);
    expect(existsSync(cachePath)).toBe(false);
    expect(result.schemaSource).toBeUndefined();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('invalid JSON');
  });

  test('missing files are skipped and nothing is fetched', async () => {
    const fetcher = countingFetcher();
    const { errors } = await validateClaudeSettingsFiles(
      [join(dir, 'does-not-exist', 'settings.json')],
      options({ fetchSchema: fetcher.fetchSchema }),
    );
    expect(errors).toEqual([]);
    expect(fetcher.calls()).toBe(0);
  });
});

describe('settings schema cache', () => {
  test('the first launch fetches and caches; the next one with the same version does not fetch', async () => {
    const paths = writeFiles({ 'settings.json': JSON.stringify({ sandbox: { enabled: true } }) });
    const fetcher = countingFetcher();

    const first = await validateClaudeSettingsFiles(paths, options({ fetchSchema: fetcher.fetchSchema }));
    expect(first.schemaSource).toEqual({ kind: 'fetched', claudeVersion: '2.1.4' });
    expect(readCachedSchema(cachePath, '2.1.4')).toEqual(schema);

    const second = await validateClaudeSettingsFiles(paths, options({ fetchSchema: fetcher.fetchSchema }));
    expect(second.schemaSource).toEqual({ kind: 'cached', claudeVersion: '2.1.4' });
    expect(second.errors).toEqual([]);
    expect(fetcher.calls()).toBe(1);
  });

  test('a cached schema still reports violations', async () => {
    writeCachedSchema(cachePath, '2.1.4', schema);
    const paths = writeFiles({ 'settings.json': JSON.stringify({ sandbox: { enabeld: true } }) });
    const fetcher = countingFetcher();
    const result = await validateClaudeSettingsFiles(paths, options({ fetchSchema: fetcher.fetchSchema }));
    expect(result.schemaSource).toEqual({ kind: 'cached', claudeVersion: '2.1.4' });
    expect(result.errors).toHaveLength(1);
    expect(fetcher.calls()).toBe(0);
  });

  test('a new Claude version fetches again and replaces the cached entry', async () => {
    writeCachedSchema(cachePath, '2.1.3', schema);
    const paths = writeFiles({ 'settings.json': JSON.stringify({}) });
    const fetcher = countingFetcher();
    const result = await validateClaudeSettingsFiles(paths, options({ fetchSchema: fetcher.fetchSchema }));
    expect(result.schemaSource).toEqual({ kind: 'fetched', claudeVersion: '2.1.4' });
    expect(fetcher.calls()).toBe(1);
    expect(readCachedSchema(cachePath, '2.1.3')).toBeUndefined();
    expect(readCachedSchema(cachePath, '2.1.4')).toEqual(schema);
  });

  test('a failed fetch is an error even when an older version is cached', async () => {
    writeCachedSchema(cachePath, '2.1.3', schema);
    const paths = writeFiles({ 'settings.json': JSON.stringify({}) });
    const result = await validateClaudeSettingsFiles(paths, options({
      fetchSchema: async () => {
        throw new Error('offline');
      },
    }));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('could not fetch the settings schema');
    expect(readCachedSchema(cachePath, '2.1.3')).toEqual(schema);
  });

  test('settings that fail validation against a fetched schema do not trigger a second fetch, and the schema is cached', async () => {
    const paths = writeFiles({ 'settings.json': JSON.stringify({ sandbox: { enabeld: true } }) });
    const fetcher = countingFetcher();
    const result = await validateClaudeSettingsFiles(paths, options({ fetchSchema: fetcher.fetchSchema }));
    expect(result.errors).toHaveLength(1);
    expect(fetcher.calls()).toBe(1);
    expect(readCachedSchema(cachePath, '2.1.4')).toEqual(schema);
  });

  test('an unknown Claude version fetches live without reading or writing the cache', async () => {
    writeCachedSchema(cachePath, '2.1.4', schema);
    const before = readFileSync(cachePath, 'utf8');
    const paths = writeFiles({ 'settings.json': JSON.stringify({}) });
    const fetcher = countingFetcher();
    const result = await validateClaudeSettingsFiles(paths, options({
      fetchSchema: fetcher.fetchSchema,
      claudeVersion: () => ({ unknown: 'claude --version could not run: ENOENT' }),
    }));
    expect(result.errors).toEqual([]);
    expect(result.schemaSource).toEqual({ kind: 'live' });
    expect(result.claudeVersionUnknown).toContain('ENOENT');
    expect(fetcher.calls()).toBe(1);
    expect(readFileSync(cachePath, 'utf8')).toBe(before);
  });

  test('a malformed cache file is a silent miss and is overwritten', async () => {
    mkdirSync(join(dir, 'cache'), { recursive: true });
    writeFileSync(cachePath, '{ not json');
    const paths = writeFiles({ 'settings.json': JSON.stringify({}) });
    const fetcher = countingFetcher();
    const result = await validateClaudeSettingsFiles(paths, options({ fetchSchema: fetcher.fetchSchema }));
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.schemaSource).toEqual({ kind: 'fetched', claudeVersion: '2.1.4' });
    expect(readCachedSchema(cachePath, '2.1.4')).toEqual(schema);
  });

  test('a cached schema the overlay cannot patch is a miss', async () => {
    writeCachedSchema(cachePath, '2.1.4', { type: 'object', properties: {} });
    const paths = writeFiles({ 'settings.json': JSON.stringify({}) });
    const fetcher = countingFetcher();
    const result = await validateClaudeSettingsFiles(paths, options({ fetchSchema: fetcher.fetchSchema }));
    expect(result.errors).toEqual([]);
    expect(result.schemaSource).toEqual({ kind: 'fetched', claudeVersion: '2.1.4' });
    expect(fetcher.calls()).toBe(1);
    expect(readCachedSchema(cachePath, '2.1.4')).toEqual(schema);
  });

  test('a fetched schema that does not compile is an error and is not cached', async () => {
    const paths = writeFiles({ 'settings.json': JSON.stringify({}) });
    const result = await validateClaudeSettingsFiles(paths, options({
      fetchSchema: countingFetcher({ type: 'object', properties: {} }).fetchSchema,
    }));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("schemastore's layout changed");
    expect(existsSync(cachePath)).toBe(false);
  });

  test('a cache that cannot be written is a warning, not an error', async () => {
    mkdirSync(join(dir, 'cache'));
    chmodSync(join(dir, 'cache'), 0o500);
    try {
      const paths = writeFiles({ 'settings.json': JSON.stringify({}) });
      const result = await validateClaudeSettingsFiles(paths, options());
      expect(result.errors).toEqual([]);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('could not cache the settings schema');
    } finally {
      chmodSync(join(dir, 'cache'), 0o700);
    }
  });
});

describe('parseClaudeVersion', () => {
  test('takes the first token of claude --version', () => {
    expect(parseClaudeVersion('2.1.4 (Claude Code)\n')).toBe('2.1.4');
    expect(parseClaudeVersion('2.2.0-beta.1 (Claude Code)')).toBe('2.2.0-beta.1');
  });

  test('rejects output without a version', () => {
    expect(parseClaudeVersion('')).toBeUndefined();
    expect(parseClaudeVersion('command not found')).toBeUndefined();
  });
});

describe('claudeSettingsSchemaCachePath', () => {
  test('uses XDG_CACHE_HOME when set, ~/.cache otherwise', () => {
    expect(claudeSettingsSchemaCachePath({ XDG_CACHE_HOME: '/x' }, '/home/u')).toBe('/x/safe-agent-cli/claude-settings-schema.json');
    expect(claudeSettingsSchemaCachePath({}, '/home/u')).toBe('/home/u/.cache/safe-agent-cli/claude-settings-schema.json');
    expect(claudeSettingsSchemaCachePath({ XDG_CACHE_HOME: ' ' }, '/home/u')).toBe('/home/u/.cache/safe-agent-cli/claude-settings-schema.json');
  });
});
