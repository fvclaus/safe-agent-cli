import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  DECLINED_EFFORT_LEVEL_UPDATES_KEY,
  applyEffortLevel,
  effortLevelDifferences,
  ensureDefaultEffortLevel,
  type DefaultEffortLevelDeps,
} from '../src/default-effort-level.js';
import {
  effortLevelUpdateKey,
  type EffortLevelUpdateChoice,
  type EffortLevelUpdatePromptProps,
} from '../src/default-effort-level-prompt.js';
import { plainLines } from '../src/launch-log.js';

class Exit extends Error {
  constructor(readonly code: number) { super(`exit ${code}`); }
}

let home: string;
let project: string;
let statePath: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'home-'));
  project = mkdtempSync(join(tmpdir(), 'project-'));
  statePath = join(home, '.config', 'safe-agent-cli', 'state.json');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

function writeGlobal(settings: Record<string, unknown>): void {
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(settings));
}

const localPath = (): string => join(project, '.claude', 'settings.local.json');

function writeLocal(settings: Record<string, unknown>): void {
  mkdirSync(join(project, '.claude'), { recursive: true });
  writeFileSync(localPath(), JSON.stringify(settings, null, 2) + '\n');
}

function readLocal(): Record<string, unknown> {
  return JSON.parse(readFileSync(localPath(), 'utf8'));
}

function readState(): Record<string, unknown> {
  return JSON.parse(readFileSync(statePath, 'utf8'));
}

async function run(
  overrides: Partial<DefaultEffortLevelDeps> & { choice?: EffortLevelUpdateChoice } = {},
): Promise<{ lines: string[]; prompted: EffortLevelUpdatePromptProps[]; exitCode: number | undefined }> {
  const lines: string[] = [];
  const prompted: EffortLevelUpdatePromptProps[] = [];
  const { choice, ...rest } = overrides;
  let exitCode: number | undefined;
  try {
    await ensureDefaultEffortLevel((level, msg) => lines.push(plainLines(level, msg).join('\n')), {
      home,
      cwd: project,
      statePath,
      isInteractive: true,
      prompt: async props => { prompted.push(props); return choice ?? 'abort'; },
      exit: code => { throw new Exit(code); },
      ...rest,
    });
  } catch (e) {
    if (!(e instanceof Exit)) throw e;
    exitCode = e.code;
  }
  return { lines, prompted, exitCode };
}

describe('ensureDefaultEffortLevel', () => {
  test('stops the launch when ~/.claude/settings.json is missing', async () => {
    const { lines, exitCode } = await run();
    expect(exitCode).toBe(1);
    expect(lines[0]).toStartWith('ERROR:');
    expect(existsSync(localPath())).toBe(false);
  });

  test('stops the launch when the global file has no top-level effortLevel', async () => {
    writeGlobal({ modelSettings: { 'claude-opus-5-5': { effortLevel: 'high' } } });
    const { lines, exitCode } = await run();
    expect(exitCode).toBe(1);
    expect(lines[0]).toContain('has no top-level effortLevel');
  });

  test('copies the global effortLevel silently into a project without one', async () => {
    writeGlobal({ effortLevel: 'high' });
    writeLocal({ sandbox: { enabled: true } });
    const { lines, prompted } = await run();
    expect(prompted).toHaveLength(0);
    expect(readLocal()).toEqual({
      $schema: 'https://json.schemastore.org/claude-code-settings.json',
      sandbox: { enabled: true },
      effortLevel: 'high',
    });
    expect(lines).toEqual([`OK: defaulted effortLevel to "high" in ${localPath()}`]);
  });

  test('leaves a project that already matches untouched', async () => {
    writeGlobal({ effortLevel: 'high' });
    writeLocal({ effortLevel: 'high' });
    const before = readFileSync(localPath(), 'utf8');
    const { lines, prompted } = await run();
    expect(prompted).toHaveLength(0);
    expect(lines).toEqual([]);
    expect(readFileSync(localPath(), 'utf8')).toBe(before);
  });

  test('y replaces a differing top-level value and per-model entries', async () => {
    writeGlobal({ effortLevel: 'high' });
    writeLocal({
      effortLevel: 'medium',
      modelSettings: {
        'claude-opus-5-5': { effortLevel: 'medium' },
        'claude-fable-5-2': { effortLevel: 'low', autoCompactWindow: 1000000 },
      },
    });
    const { prompted, lines } = await run({ choice: 'update' });
    expect(prompted).toHaveLength(1);
    expect(prompted[0]!.differences).toEqual([
      { setting: 'effortLevel', value: 'medium' },
      { setting: 'modelSettings.claude-opus-5-5.effortLevel', value: 'medium' },
      { setting: 'modelSettings.claude-fable-5-2.effortLevel', value: 'low' },
    ]);
    expect(readLocal()).toEqual({
      $schema: 'https://json.schemastore.org/claude-code-settings.json',
      effortLevel: 'high',
      modelSettings: { 'claude-fable-5-2': { autoCompactWindow: 1000000 } },
    });
    expect(lines.at(-1)).toStartWith('OK: set effortLevel to "high"');
  });

  test('asks about leftover per-model entries even without a top-level value', async () => {
    writeGlobal({ effortLevel: 'high' });
    writeLocal({ modelSettings: { 'claude-opus-5-5': { effortLevel: 'medium' } } });
    const { prompted } = await run({ choice: 'update' });
    expect(prompted[0]!.differences).toEqual([
      { setting: 'effortLevel', value: undefined },
      { setting: 'modelSettings.claude-opus-5-5.effortLevel', value: 'medium' },
    ]);
    expect(readLocal()).toEqual({
      $schema: 'https://json.schemastore.org/claude-code-settings.json',
      effortLevel: 'high',
    });
  });

  test('n keeps the project settings and stays silent until the global value changes', async () => {
    writeGlobal({ effortLevel: 'high' });
    writeLocal({ effortLevel: 'medium' });
    const before = readFileSync(localPath(), 'utf8');

    const first = await run({ choice: 'keep' });
    expect(first.prompted).toHaveLength(1);
    expect(first.lines.at(-1)).toStartWith('SKIP:');
    expect(readFileSync(localPath(), 'utf8')).toBe(before);
    expect(readState()[DECLINED_EFFORT_LEVEL_UPDATES_KEY]).toEqual({ [project]: 'high' });

    const second = await run({ choice: 'update' });
    expect(second.prompted).toHaveLength(0);
    expect(second.lines).toEqual([]);
    expect(readFileSync(localPath(), 'utf8')).toBe(before);

    writeGlobal({ effortLevel: 'xhigh' });
    const third = await run({ choice: 'update' });
    expect(third.prompted).toHaveLength(1);
    expect(readLocal()['effortLevel']).toBe('xhigh');
    expect(readState()[DECLINED_EFFORT_LEVEL_UPDATES_KEY]).toEqual({});
  });

  test('keeps other state keys and other projects\' declines', async () => {
    mkdirSync(join(home, '.config', 'safe-agent-cli'), { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      lastClaudeUpdate: 'x',
      [DECLINED_EFFORT_LEVEL_UPDATES_KEY]: { '/other': 'high' },
    }));
    writeGlobal({ effortLevel: 'high' });
    writeLocal({ effortLevel: 'low' });
    await run({ choice: 'keep' });
    expect(readState()).toEqual({
      lastClaudeUpdate: 'x',
      [DECLINED_EFFORT_LEVEL_UPDATES_KEY]: { '/other': 'high', [project]: 'high' },
    });
  });

  test('Esc/Ctrl+C stops the launch without changing anything', async () => {
    writeGlobal({ effortLevel: 'high' });
    writeLocal({ effortLevel: 'medium' });
    const before = readFileSync(localPath(), 'utf8');
    const { exitCode, lines } = await run({ choice: 'abort' });
    expect(exitCode).toBe(1);
    expect(lines.at(-1)).toStartWith('ERROR:');
    expect(readFileSync(localPath(), 'utf8')).toBe(before);
    expect(existsSync(statePath)).toBe(false);
  });

  test('without a terminal nothing changes and nothing is remembered', async () => {
    writeGlobal({ effortLevel: 'high' });
    writeLocal({ effortLevel: 'medium' });
    const before = readFileSync(localPath(), 'utf8');
    const { prompted, lines } = await run({ isInteractive: false });
    expect(prompted).toHaveLength(0);
    expect(lines).toEqual([]);
    expect(readFileSync(localPath(), 'utf8')).toBe(before);
    expect(existsSync(statePath)).toBe(false);
  });
});

describe('effortLevelDifferences', () => {
  test('nothing when the project has no effort setting or matches', () => {
    expect(effortLevelDifferences({}, 'high')).toEqual([]);
    expect(effortLevelDifferences({ effortLevel: 'high' }, 'high')).toEqual([]);
    expect(effortLevelDifferences({ modelSettings: { m: { autoCompactWindow: 1 } } }, 'high')).toEqual([]);
  });

  test('a per-model entry counts even when it equals the global value', () => {
    expect(effortLevelDifferences({ effortLevel: 'high', modelSettings: { m: { effortLevel: 'high' } } }, 'high'))
      .toEqual([
        { setting: 'effortLevel', value: 'high' },
        { setting: 'modelSettings.m.effortLevel', value: 'high' },
      ]);
  });
});

describe('applyEffortLevel', () => {
  test('leaves modelSettings without effort entries alone', () => {
    const settings: Record<string, unknown> = { modelSettings: { m: { autoCompactWindow: 1 } } };
    applyEffortLevel(settings, 'high');
    expect(settings).toEqual({ effortLevel: 'high', modelSettings: { m: { autoCompactWindow: 1 } } });
  });
});

describe('effortLevelUpdateKey', () => {
  test('y updates, n keeps, Esc and Ctrl+C abort, everything else waits', () => {
    expect(effortLevelUpdateKey('y', {})).toBe('update');
    expect(effortLevelUpdateKey('Y', {})).toBe('update');
    expect(effortLevelUpdateKey('n', {})).toBe('keep');
    expect(effortLevelUpdateKey('N', {})).toBe('keep');
    expect(effortLevelUpdateKey('', { escape: true })).toBe('abort');
    expect(effortLevelUpdateKey('c', { ctrl: true })).toBe('abort');
    expect(effortLevelUpdateKey('', { return: true })).toBeUndefined();
    expect(effortLevelUpdateKey('q', {})).toBeUndefined();
  });
});
