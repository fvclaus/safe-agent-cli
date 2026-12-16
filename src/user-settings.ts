import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Log } from './launch-log.js';
import type { NotifyImmediate } from './notify/hooks.js';
import { DEFAULT_NOTIFY_TIMEOUT_SECONDS } from './notify/relay.js';

// safe-agent-cli's own user settings, distinct from the .claude/settings*.json
// files owned by Claude Code. Optional file; every setting has a default.
//
// Parsing is deliberately strict: this tool's founding grievance is Claude Code
// silently ignoring malformed settings files, so ours hard-fails on bad JSON or
// wrong types, and on unrecognized keys (an opt-in boolean disabled by a
// typo would otherwise fail silently — the exact failure mode we exist to stop).

export interface UserSettings {
  /** Verify rtk (https://github.com/rtk-ai/rtk) is initialized before launching Claude. */
  checkRtk: boolean;
  /**
   * Directory of markdown fragments to compose into CLAUDE.local.md before
   * each launch. Its mere presence is the on/off switch for this feature —
   * there is no separate boolean; leave it unset to skip generation entirely.
   */
  claudeFragmentsDir?: string;
  /**
   * Extra directory names to skip (in addition to the fixed default set —
   * node_modules, .git, dist, build, .next, target, vendor) when
   * sbx-claude-code-generic scans the project for symlinks pointing outside it.
   */
  sbxSymlinkScanExcludeDirs?: string[];
  /**
   * Model a Claude launch writes as `model` into the project's
   * .claude/settings.local.json when that file names none — an alias such as
   * "opus" or a full model id, passed on verbatim. Unset means no model is
   * written.
   */
  defaultClaudeModel?: string;
  /**
   * Dockerfile sbx-claude-code builds the sandbox image from when the project
   * has no `sbx/Dockerfile` of its own (`~` expanded). Unset means the
   * repository's minimal default.
   */
  sbxDockerfile?: string;
  /**
   * Hosts sbx-claude-code adds to sbx's machine-wide network policy on every
   * launch (`sbx policy allow network`), next to `localhost`. Exact hosts,
   * `*.` wildcards and `host:port`, as sbx accepts them.
   */
  sbxNetworkAllow?: string[];
  /**
   * `~/...` files sbx-claude-code copies into the sandbox on every launch, to
   * the same `~`-relative path there (e.g. a statusLine script).
   */
  sbxCopyFiles?: string[];
  /** Desktop notifications when a Claude session needs attention (safe-claude-code and sbx-claude-code). */
  notifications: boolean;
  /** Seconds a notification stays on screen; 0 keeps it until the session moves on. */
  notifyTimeoutSeconds: number;
  /** Moments that notify at once instead of after Claude Code's own delay. */
  notifyImmediate: NotifyImmediate[];
  /** The relay also logs the raw payload of every request, message text included. */
  notifyDebug: boolean;
}

const DEFAULTS: UserSettings = {
  checkRtk: false,
  notifications: true,
  notifyTimeoutSeconds: DEFAULT_NOTIFY_TIMEOUT_SECONDS,
  notifyImmediate: [],
  notifyDebug: false,
};

const NOTIFY_IMMEDIATE_VALUES: readonly NotifyImmediate[] = ['permission', 'finished'];

// Keys tolerated without an error but carrying no meaning for us.
const IGNORED_KEYS = new Set(['$schema']);

const KNOWN_KEYS = [
  'checkRtk',
  'claudeFragmentsDir',
  'defaultClaudeModel',
  'notifications',
  'notifyDebug',
  'notifyImmediate',
  'notifyTimeoutSeconds',
  'sbxCopyFiles',
  'sbxDockerfile',
  'sbxNetworkAllow',
  'sbxSymlinkScanExcludeDirs',
];

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string' && v.trim() !== '');
}

export function userSettingsPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const xdg = env['XDG_CONFIG_HOME']?.trim();
  return join(xdg || join(home, '.config'), 'safe-agent-cli', 'settings.json');
}

export interface ParsedUserSettings {
  settings: UserSettings;
  /** Malformed JSON, wrong types, unrecognized keys. Non-empty ⇒ settings are DEFAULTS. */
  errors: string[];
}

export function parseUserSettings(content: string): ParsedUserSettings {
  const errors: string[] = [];

  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (e) {
    errors.push(`invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
    return { settings: DEFAULTS, errors };
  }

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    errors.push('must be a JSON object');
    return { settings: DEFAULTS, errors };
  }

  const obj = raw as Record<string, unknown>;
  const settings: UserSettings = { ...DEFAULTS };

  for (const [key, value] of Object.entries(obj)) {
    if (key === 'checkRtk' || key === 'notifications' || key === 'notifyDebug') {
      if (typeof value !== 'boolean') {
        errors.push(`"${key}" must be a boolean, got ${JSON.stringify(value)}`);
        continue;
      }
      settings[key] = value;
    } else if (key === 'notifyTimeoutSeconds') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        errors.push(`"notifyTimeoutSeconds" must be a number of seconds >= 0 (0 = until the session moves on), got ${JSON.stringify(value)}`);
        continue;
      }
      settings.notifyTimeoutSeconds = value;
    } else if (key === 'notifyImmediate') {
      if (!Array.isArray(value) || !value.every((v) => NOTIFY_IMMEDIATE_VALUES.includes(v as NotifyImmediate))) {
        errors.push(`"notifyImmediate" must be an array of "permission" and/or "finished", got ${JSON.stringify(value)}`);
        continue;
      }
      settings.notifyImmediate = [...new Set(value as NotifyImmediate[])];
    } else if (key === 'claudeFragmentsDir') {
      if (typeof value !== 'string' || value.trim() === '') {
        errors.push(`"claudeFragmentsDir" must be a non-empty string, got ${JSON.stringify(value)}`);
        continue;
      }
      settings.claudeFragmentsDir = value;
    } else if (key === 'sbxSymlinkScanExcludeDirs') {
      if (!isStringArray(value)) {
        errors.push(`"sbxSymlinkScanExcludeDirs" must be an array of non-empty strings, got ${JSON.stringify(value)}`);
        continue;
      }
      settings.sbxSymlinkScanExcludeDirs = value;
    } else if (key === 'defaultClaudeModel') {
      if (typeof value !== 'string' || value.trim() === '') {
        errors.push(`"defaultClaudeModel" must be a non-empty string, got ${JSON.stringify(value)}`);
        continue;
      }
      settings.defaultClaudeModel = value;
    } else if (key === 'sbxDockerfile') {
      if (typeof value !== 'string' || value.trim() === '') {
        errors.push(`"${key}" must be a non-empty string, got ${JSON.stringify(value)}`);
        continue;
      }
      settings[key] = value;
    } else if (key === 'sbxNetworkAllow') {
      if (!isStringArray(value)) {
        errors.push(`"sbxNetworkAllow" must be an array of non-empty strings, got ${JSON.stringify(value)}`);
        continue;
      }
      settings.sbxNetworkAllow = value;
    } else if (key === 'sbxCopyFiles') {
      if (!isStringArray(value) || !value.every((v) => v.startsWith('~/'))) {
        errors.push(`"sbxCopyFiles" must be an array of paths starting with "~/", got ${JSON.stringify(value)}`);
        continue;
      }
      settings.sbxCopyFiles = value;
    } else if (!IGNORED_KEYS.has(key)) {
      errors.push(
        'unrecognized key "' + key + '" — check for typos ' +
        `(known keys: ${KNOWN_KEYS.join(', ')})`,
      );
    }
  }

  if (errors.length > 0) return { settings: DEFAULTS, errors };
  return { settings, errors };
}

/**
 * Load the user settings file, or defaults when it doesn't exist. Any error
 * aborts the launch — a broken settings file must never silently degrade into
 * "setting off".
 */
export function loadUserSettings(
  log: Log,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): UserSettings {
  const path = userSettingsPath(env, home);
  if (!existsSync(path)) return { ...DEFAULTS };

  const { settings, errors } = parseUserSettings(readFileSync(path, 'utf8'));
  if (errors.length > 0) {
    for (const e of errors) {
      log('error', `${path}: ${e}`);
    }
    log('error', 'Fix the settings file before launching.');
    process.exit(1);
  }
  return settings;
}
