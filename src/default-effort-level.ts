import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeLocalSettingsPath, readClaudeLocalSettings, updateClaudeLocalSettings } from './claude-local-settings.js';
import { promptEffortLevelUpdate, type EffortLevelUpdateChoice, type EffortLevelUpdatePromptProps } from './default-effort-level-prompt.js';
import { loadLocalState, localStatePath, writeLocalStateKey } from './local-state.js';
import type { Log } from './launch-log.js';

// `/effort` saves its pick per model in the user's ~/.claude/settings.json
// (modelSettings.<model>.effortLevel), shared across every project, so an
// effort level picked in one session becomes the start of the next one
// everywhere. The top-level effortLevel in that file is never written by
// `/effort`, so it is the user's stable default — but Claude Code ignores it
// there for current models. This copies it as the top-level effortLevel into
// the PROJECT's .claude/settings.local.json, where it applies to every model
// and outranks the per-model levels `/effort` saves in the user file.
//
// The first copy is silent. When the project already says something else — a
// different top-level effortLevel, or any per-model effortLevel, which would
// override the top-level one within the same file — the user is asked once
// whether to replace it. A "no" is remembered per project together with the
// global value it refused, so the question returns only once that value
// changes. Without a terminal nothing changes, or, with `stopWithoutTerminal`
// (headless sbx workers), the launch stops with what to resolve by hand.

/** Local state key: launch folder -> the global effortLevel whose update the user declined there. */
export const DECLINED_EFFORT_LEVEL_UPDATES_KEY = 'declinedEffortLevelUpdates';

export interface EffortLevelDifference {
  /** Dotted settings path, e.g. `effortLevel` or `modelSettings.claude-opus-5-5.effortLevel`. */
  setting: string;
  /** The project's value; undefined when not set. */
  value: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Where the project's settings would make Claude Code use something other
 * than `globalEffortLevel`: every per-model effortLevel, and the top-level one
 * if it differs. When there is a per-model entry, the top-level value is
 * listed too, even when it matches or is unset, so the prompt shows the whole
 * picture. Empty when the project already agrees or has no effort setting yet.
 */
export function effortLevelDifferences(
  localSettings: Record<string, unknown>,
  globalEffortLevel: string,
): EffortLevelDifference[] {
  const perModel: EffortLevelDifference[] = [];
  const modelSettings = localSettings['modelSettings'];
  if (isObject(modelSettings)) {
    for (const [model, entry] of Object.entries(modelSettings)) {
      if (isObject(entry) && entry['effortLevel'] !== undefined) {
        perModel.push({ setting: `modelSettings.${model}.effortLevel`, value: entry['effortLevel'] });
      }
    }
  }
  const topLevel = localSettings['effortLevel'];
  const topLevelDiffers = topLevel !== undefined && topLevel !== globalEffortLevel;
  if (perModel.length === 0 && !topLevelDiffers) return [];
  return [{ setting: 'effortLevel', value: topLevel }, ...perModel];
}

/**
 * Sets the top-level effortLevel and removes every per-model effortLevel,
 * keeping the other keys of a model's entry; an entry left empty is removed,
 * and so is a `modelSettings` left empty.
 */
export function applyEffortLevel(settings: Record<string, unknown>, globalEffortLevel: string): void {
  settings['effortLevel'] = globalEffortLevel;
  const modelSettings = settings['modelSettings'];
  if (!isObject(modelSettings)) return;
  for (const [model, entry] of Object.entries(modelSettings)) {
    if (!isObject(entry) || entry['effortLevel'] === undefined) continue;
    delete entry['effortLevel'];
    if (Object.keys(entry).length === 0) delete modelSettings[model];
  }
  if (Object.keys(modelSettings).length === 0) delete settings['modelSettings'];
}

export interface DefaultEffortLevelDeps {
  home: string;
  cwd: string;
  statePath: string;
  isInteractive: boolean;
  /** Without a terminal, throw instead of leaving the project's differing settings alone. */
  stopWithoutTerminal: boolean;
  prompt: (props: EffortLevelUpdatePromptProps) => Promise<EffortLevelUpdateChoice>;
}

function defaultDeps(): DefaultEffortLevelDeps {
  return {
    home: homedir(),
    cwd: process.cwd(),
    statePath: localStatePath(),
    isInteractive: Boolean(process.stdin.isTTY),
    stopWithoutTerminal: false,
    prompt: promptEffortLevelUpdate,
  };
}

function readGlobalEffortLevel(globalSettingsPath: string): string {
  const fail = (reason: string): never => {
    throw new Error(
      `${reason}. safe-agent-cli copies its top-level effortLevel into every project's ` +
        '.claude/settings.local.json as the default effort level; add one, e.g. "effortLevel": "high".',
    );
  };
  if (!existsSync(globalSettingsPath)) return fail(`${globalSettingsPath} does not exist`);
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(globalSettingsPath, 'utf8'));
  } catch (e) {
    return fail(`could not parse ${globalSettingsPath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const effortLevel = isObject(settings) ? settings['effortLevel'] : undefined;
  if (typeof effortLevel !== 'string' || effortLevel === '') {
    return fail(`${globalSettingsPath} has no top-level effortLevel`);
  }
  return effortLevel;
}

function loadDeclined(statePath: string, log: Log): Record<string, unknown> {
  const { state, warning } = loadLocalState(statePath);
  if (warning !== undefined) log('warning', warning);
  const declined = state[DECLINED_EFFORT_LEVEL_UPDATES_KEY];
  return isObject(declined) ? declined : {};
}

function saveDeclined(statePath: string, declined: Record<string, unknown>, log: Log): void {
  const warning = writeLocalStateKey(statePath, DECLINED_EFFORT_LEVEL_UPDATES_KEY, declined);
  if (warning !== undefined) log('warning', warning);
}

export async function ensureDefaultEffortLevel(
  log: Log,
  overrides: Partial<DefaultEffortLevelDeps> = {},
): Promise<void> {
  const deps = { ...defaultDeps(), ...overrides };
  const globalSettingsPath = join(deps.home, '.claude', 'settings.json');
  const localSettingsPath = claudeLocalSettingsPath(deps.cwd);
  const globalEffortLevel = readGlobalEffortLevel(globalSettingsPath);

  const localSettings = readClaudeLocalSettings(deps.cwd);
  const differences = effortLevelDifferences(localSettings, globalEffortLevel);

  if (differences.length === 0) {
    if (localSettings['effortLevel'] !== undefined) return;
    updateClaudeLocalSettings(settings => applyEffortLevel(settings, globalEffortLevel), deps.cwd);
    log('ok', `defaulted effortLevel to "${globalEffortLevel}" in ${localSettingsPath}`);
    return;
  }

  const declined = loadDeclined(deps.statePath, log);
  if (declined[deps.cwd] === globalEffortLevel) return;
  if (!deps.isInteractive) {
    if (!deps.stopWithoutTerminal) return;
    throw new Error(
      `${localSettingsPath} sets effort levels that differ from the global effortLevel "${globalEffortLevel}" ` +
        `(${differences.map((d) => `${d.setting}: ${JSON.stringify(d.value)}`).join(', ')}), and there is no ` +
        'terminal to ask whether to replace them. Run sbx-claude-code once from a terminal in that folder to answer, or ' +
        'make them agree by hand.',
    );
  }

  const choice = await deps.prompt({ globalEffortLevel, differences });
  if (choice === 'abort') {
    throw new Error('aborted at the effort level question.');
  }
  if (choice === 'keep') {
    saveDeclined(deps.statePath, { ...declined, [deps.cwd]: globalEffortLevel }, log);
    log(
      'skip', `kept this project's effort settings in ${localSettingsPath}; asked again once the global ` +
        `effortLevel changes from "${globalEffortLevel}"`,
    );
    return;
  }

  updateClaudeLocalSettings(settings => applyEffortLevel(settings, globalEffortLevel), deps.cwd);
  if (deps.cwd in declined) {
    const { [deps.cwd]: _, ...rest } = declined;
    saveDeclined(deps.statePath, rest, log);
  }
  log(
    'ok', `set effortLevel to "${globalEffortLevel}" and removed per-model effortLevel entries in ${localSettingsPath}`,
  );
}
