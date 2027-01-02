import { canonicalPluginIds, isPlainObject, OFFICIAL_MARKETPLACE } from './settings-plan.js';
import { runCommand } from '../../run-command.js';
import { messageLines } from '../../reporting/plain.js';
import { info, ok, warn } from './stage-log.js';

export interface PluginInstallPlan {
  marketplaces: { name: string; source: string }[];
  plugins: string[];
  warnings: string[];
}

/** The `claude plugin marketplace add` source of a settings.json marketplace entry, or null for one the sandbox cannot reach (a `directory`/`file` source is a host path). */
function marketplaceSource(entry: unknown): string | null {
  if (!isPlainObject(entry) || !isPlainObject(entry['source'])) return null;
  const { source, repo, url } = entry['source'];
  if (source === 'github' && typeof repo === 'string') return repo;
  if ((source === 'git' || source === 'url') && typeof url === 'string') return url;
  return null;
}

/** Which marketplaces to add and plugins to install so the sandbox's own plugin cache holds every plugin the host has enabled. */
export function pluginInstallPlan(hostSettings: Record<string, unknown>): PluginInstallPlan {
  const enabled = isPlainObject(hostSettings['enabledPlugins']) ? canonicalPluginIds(hostSettings['enabledPlugins']) : {};
  const declared = isPlainObject(hostSettings['extraKnownMarketplaces']) ? hostSettings['extraKnownMarketplaces'] : {};
  const marketplaces = new Map<string, string>();
  const plugins: string[] = [];
  const warnings: string[] = [];
  for (const [id, on] of Object.entries(enabled)) {
    if (on !== true) continue;
    const name = id.slice(id.lastIndexOf('@') + 1);
    const source = name === OFFICIAL_MARKETPLACE.name ? OFFICIAL_MARKETPLACE.source : marketplaceSource(declared[name]);
    if (!id.includes('@') || source === null) {
      warnings.push(`plugin ${id} not installed: marketplace ${name} has no github/git/url source in the host's extraKnownMarketplaces`);
      continue;
    }
    marketplaces.set(name, source);
    plugins.push(id);
  }
  return { marketplaces: [...marketplaces].map(([name, source]) => ({ name, source })), plugins, warnings };
}

/** The names a JSON file in the sandbox's ~/.claude/plugins holds as keys; empty when it can't be read, so that the installer runs and names the problem. */
async function cachedNames(sandboxName: string, file: string, entriesOf: (json: Record<string, unknown>) => unknown): Promise<Set<string>> {
  const { stdout } = await runCommand(['sbx', 'exec', sandboxName, 'bash', '-c', 'cat "$HOME/.claude/plugins/$1"', '_', file]);
  try {
    const json: unknown = JSON.parse(stdout);
    const entries = isPlainObject(json) ? entriesOf(json) : undefined;
    return new Set(isPlainObject(entries) ? Object.keys(entries) : []);
  } catch {
    return new Set();
  }
}

/** Runs `claude plugin <args>` in the sandbox; undefined when it worked, else everything it said about the failure, one indented line each. */
async function pluginCommandError(sandboxName: string, args: readonly string[]): Promise<string | undefined> {
  const result = await runCommand(['sbx', 'exec', sandboxName, 'claude', 'plugin', ...args]);
  if (result.exitCode === 0) {
    for (const line of messageLines(result.stdout)) info(line);
    return undefined;
  }
  const said = messageLines(result.stderr.trim() || result.stdout);
  const lines = said.length > 0 ? said : [`exit code ${result.exitCode}`];
  return lines.map((line) => `  ${line.replace(/^✘ /, '')}`).join('\n');
}

/**
 * The sandbox has its own plugin cache, so `enabledPlugins` alone leaves every host plugin uncached. Installs what is
 * missing; cached plugins are left alone. Throws when a marketplace or plugin can't be installed, after trying all of
 * them, with what the installer said about each.
 */
export async function installHostPlugins(sandboxName: string, hostSettings: Record<string, unknown> | undefined): Promise<void> {
  const { marketplaces, plugins, warnings } = pluginInstallPlan(hostSettings ?? {});
  for (const w of warnings) warn(w);
  if (plugins.length === 0) {
    info('the host has no enabled plugins to install');
    return;
  }
  const [known, installed] = await Promise.all([
    cachedNames(sandboxName, 'known_marketplaces.json', (json) => json),
    cachedNames(sandboxName, 'installed_plugins.json', (json) => json['plugins']),
  ]);
  const missing = plugins.filter((id) => !installed.has(id));
  if (missing.length === 0) {
    ok(`the host's ${plugins.length} enabled plugin(s) are installed`);
    return;
  }
  info(`installing ${missing.length} of the host's ${plugins.length} enabled plugin(s): ${missing.join(', ')}`);
  const failures: string[] = [];
  // One after the other: every command rewrites the same JSON files.
  for (const { name, source } of marketplaces) {
    const wanted = missing.filter((id) => id.endsWith(`@${name}`));
    if (wanted.length === 0) continue;
    if (!known.has(name)) {
      const error = await pluginCommandError(sandboxName, ['marketplace', 'add', source]);
      if (error !== undefined) {
        failures.push(`could not add marketplace ${name} (${source}), needed for ${wanted.join(', ')}:\n${error}`);
        continue;
      }
    }
    for (const id of wanted) {
      const error = await pluginCommandError(sandboxName, ['install', id, '--scope', 'user']);
      if (error !== undefined) failures.push(`could not install plugin ${id}:\n${error}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `${failures.join('\n')}\nTo launch without a plugin, disable it under enabledPlugins in ~/.claude/settings.json.`,
    );
  }
  ok(`installed ${missing.join(', ')}`);
}
