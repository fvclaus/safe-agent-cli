import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { type HookRegistration, withNotifyHooks } from '../../notify/hooks.js';
import { withRtkHook } from '../rtk-sbx.js';
import { sandboxHome } from './sandbox-home.js';
import { runCommand } from '../../run-command.js';
import { copyIntoSandbox } from './sbx-cli.js';
import { info, ok, warn } from './stage-log.js';

// The settings.json keys that mean the same in a container. Permission rules
// and hooks describe the host and stay out; the sandbox gets hooks of its own
// (notifications, rtk). A statusLine command only works
// when the files it runs exist in the sandbox (sbxCopyFiles puts them there).
// crossSessionInbound decides whether messages from other sessions reach the
// sandbox's Claude without approval. The launch-log mod shows the log only in
// the fullscreen renderer, which `tui` selects.
const SETTINGS_PATCH_KEYS = [
  'enabledPlugins',
  'extraKnownMarketplaces',
  'model',
  'effortLevel',
  'statusLine',
  'crossSessionInbound',
  'outputStyle',
  'autoMemoryEnabled',
  'tui',
] as const;

type SettingsPatchKey = (typeof SETTINGS_PATCH_KEYS)[number];
type SettingsPatch = Partial<Record<SettingsPatchKey, unknown>>;

// Merged entry by entry instead of replaced, so a plugin or marketplace added
// inside the sandbox survives the next launch. The host's entry wins.
const SETTINGS_MERGED_KEYS: readonly SettingsPatchKey[] = ['enabledPlugins', 'extraKnownMarketplaces'];

/** Every fresh Claude Code knows this marketplace, so host settings never declare it; a non-interactive install still adds it first. */
export const OFFICIAL_MARKETPLACE = { name: 'claude-plugins-official', source: 'anthropics/claude-plugins-official' };

// The /plugin Discover tab installs plugins under this name, but no script can
// add it as a marketplace. Its plugins are served from the official
// marketplace's repo, so the sandbox installs and enables them under that name.
const PLUGIN_DIRECTORY = 'anthropic-plugin-directory';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keeps Claude Code's "How is Claude doing this session?" survey from appearing in a sandbox, whatever the host has. */
const SURVEY_OFF = { feedbackSurveyRate: 0 };

/** Everything the lifecycle contributes to the sandbox's settings.json, folded in once at the commit stage. */
export interface SettingsPlan {
  patch: SettingsPatch;
  /** The patch keys the host had, for the log line. */
  applied: string[];
  /** The URL our relay hooks target; handlers with it are replaced by `hooks`. */
  hookUrl: string;
  /** The relay hooks the sandbox should have (empty removes them). */
  hooks: HookRegistration[];
  /** The rtk hook's command (see ../rtk-sbx.ts); undefined removes it. */
  rtkHookCommand?: string;
}

export function emptySettingsPlan(hookUrl: string): SettingsPlan {
  return { patch: {}, applied: [], hookUrl, hooks: [] };
}

export function buildSettingsPatch(hostSettings: Record<string, unknown>): { patch: SettingsPatch; applied: string[] } {
  const patch: SettingsPatch = {};
  const applied: string[] = [];
  for (const key of SETTINGS_PATCH_KEYS) {
    if (!(key in hostSettings)) continue;
    patch[key] = hostSettings[key];
    applied.push(key);
  }
  return { patch, applied };
}

function canonicalPluginId(id: string): string {
  const suffix = `@${PLUGIN_DIRECTORY}`;
  return id.endsWith(suffix) ? `${id.slice(0, -suffix.length)}@${OFFICIAL_MARKETPLACE.name}` : id;
}

export function canonicalPluginIds(enabled: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(enabled).map(([id, on]) => [canonicalPluginId(id), on]));
}

/** Overlays `patch` onto the sandbox's `existing` settings.json. */
export function mergeSettingsPatch(existing: Record<string, unknown>, patch: SettingsPatch): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing, ...patch };
  for (const key of SETTINGS_MERGED_KEYS) {
    const ours = existing[key];
    const theirs = patch[key];
    if (isPlainObject(ours) && isPlainObject(theirs)) merged[key] = { ...ours, ...theirs };
  }
  const enabled = merged['enabledPlugins'];
  if (isPlainObject(enabled)) merged['enabledPlugins'] = canonicalPluginIds(enabled);
  return merged;
}

/** The sandbox's settings.json with the survey turned off and `plan` folded in, or null when that changes nothing. Keys the plan doesn't touch survive. */
export function applySettingsPlan(existing: Record<string, unknown>, plan: SettingsPlan): Record<string, unknown> | null {
  const patched = { ...mergeSettingsPatch(existing, plan.patch), ...SURVEY_OFF };
  const notified = withNotifyHooks(patched, plan.hookUrl, plan.hooks) ?? patched;
  const next = withRtkHook(notified, plan.rtkHookCommand);
  return JSON.stringify(next) === JSON.stringify(existing) ? null : next;
}

/** The host's ~/.claude/settings.json, or undefined when absent. It was validated by the host steps. */
export function readHostSettings(home: string = homedir()): Record<string, unknown> | undefined {
  const path = join(home, '.claude', 'settings.json');
  if (!existsSync(path)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  return isPlainObject(parsed) ? parsed : undefined;
}

/** Reads the host's keys into `plan`; the sandbox's file is written at commit. */
export function planHostSettings(plan: SettingsPlan, hostSettings: Record<string, unknown> | undefined): void {
  const { patch, applied } = buildSettingsPatch(hostSettings ?? {});
  if (applied.length === 0) {
    info("the host's settings.json has none of the synced keys");
    return;
  }
  info(`taken from the host's settings.json, written at commit: ${applied.join(', ')}`);
  plan.patch = patch;
  plan.applied = applied;
}

/**
 * `sbx cp` overwrites its destination outright, so the sandbox's settings.json
 * is pulled, the plan folded in and the result pushed back: one round trip,
 * after the setup stage, since `claude plugin install` writes the same file
 * inside the sandbox. A failure warns: the sandbox still works without it.
 */
export async function commitSandboxSettings(sandboxName: string, plan: SettingsPlan): Promise<void> {
  const home = await sandboxHome(sandboxName);
  const remote = `${home}/.claude/settings.json`;
  const tmpDir = mkdtempSync(join(tmpdir(), 'safe-agent-cli-settings-'));
  const local = join(tmpDir, 'settings.json');
  try {
    // A sandbox that never ran Claude has no settings.json: an empty start.
    const pull = await runCommand(['sbx', 'cp', `${sandboxName}:${remote}`, local]);
    let existing: Record<string, unknown> = {};
    if (pull.exitCode === 0 && existsSync(local)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(local, 'utf8'));
        if (isPlainObject(parsed)) existing = parsed;
      } catch (e) {
        warn(`the sandbox's settings.json is not valid JSON, left unchanged: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    }
    const next = applySettingsPlan(existing, plan);
    if (next === null) {
      info("the sandbox's settings.json is current");
      return;
    }
    writeFileSync(local, `${JSON.stringify(next, null, 2)}\n`);
    try {
      await copyIntoSandbox(sandboxName, local, remote);
    } catch (e) {
      warn(`could not write the sandbox's settings.json (plugins may stay inactive, notifications off): ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const parts = [
      ...plan.applied,
      'session survey off',
      plan.hooks.length > 0 ? 'notification hooks' : 'no notification hooks',
      plan.rtkHookCommand !== undefined ? 'rtk hook' : 'no rtk hook',
    ];
    ok(`sandbox settings.json updated: ${parts.join(', ')}`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
