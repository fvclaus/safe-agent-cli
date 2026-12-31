import { canonicalPluginIds, isPlainObject, OFFICIAL_MARKETPLACE } from './settings-plan.js';
import { runCommand } from '../../run-command.js';
import { info, warn } from './stage-log.js';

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

// Args: <name> <source> pairs, then "--", then plugin ids. The JSON files are
// grepped for the quoted key, since `claude plugin list` output is not meant
// for scripts.
const INSTALL_SCRIPT = `
set -u
known="$HOME/.claude/plugins/known_marketplaces.json"
installed="$HOME/.claude/plugins/installed_plugins.json"
while [ "$1" != "--" ]; do
  grep -qF "\\"$1\\"" "$known" 2>/dev/null || claude plugin marketplace add "$2" >/dev/null \\
    || echo "WARNING: could not add marketplace $1 ($2)"
  shift 2
done
shift
for p in "$@"; do
  grep -qF "\\"$p\\"" "$installed" 2>/dev/null && continue
  claude plugin install "$p" --scope user || echo "WARNING: could not install plugin $p"
done
`;

/** The sandbox has its own plugin cache, so `enabledPlugins` alone leaves every host plugin uncached. Installs what is missing; cached plugins are left alone. */
export async function installHostPlugins(sandboxName: string, hostSettings: Record<string, unknown> | undefined): Promise<void> {
  const { marketplaces, plugins, warnings } = pluginInstallPlan(hostSettings ?? {});
  for (const w of warnings) warn(w);
  if (plugins.length === 0) {
    info('the host has no enabled plugins to install');
    return;
  }
  info(`installing the host's ${plugins.length} enabled plugin(s) (cached ones are skipped)`);
  const pairs = marketplaces.flatMap((m) => [m.name, m.source]);
  // Captured, not streamed: the installer's progress would interleave with the other setup steps.
  const result = await runCommand(['sbx', 'exec', sandboxName, 'bash', '-c', INSTALL_SCRIPT, '_', ...pairs, '--', ...plugins]);
  for (const raw of `${result.stdout}\n${result.stderr}`.split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    if (line.startsWith('WARNING: ')) warn(line.slice('WARNING: '.length));
    else info(line);
  }
  if (result.exitCode !== 0) warn(`plugin install exited with code ${result.exitCode}`);
}
