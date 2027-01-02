import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchLogEntries, resetLaunchLog } from '../src/launch-log.js';
import { installHostPlugins } from '../src/sbx/lifecycle/plugins.js';
import { type LocalSbx, withLocalSbx } from './local-sbx.js';

const HOST = {
  enabledPlugins: { 'grepika@agentika': true, 'figma@claude-plugins-official': true },
  extraKnownMarketplaces: { agentika: { source: { source: 'github', repo: 'agentika-labs/market' } } },
};

const realHome = process.env['HOME'];
beforeEach(() => resetLaunchLog());
afterEach(() => {
  process.env['HOME'] = realHome;
  resetLaunchLog();
});

/** Runs `body` with a sandbox whose `claude` records its arguments, then runs the shell snippet `claude`. */
function withClaude(claude: string, body: (sbx: LocalSbx & { claudeCalls: () => string[] }) => Promise<void>): Promise<void> {
  return withLocalSbx(async (sbx) => {
    process.env['HOME'] = sbx.home;
    const calls = join(sbx.dir, 'claude-calls');
    const bin = join(sbx.dir, 'bin', 'claude');
    writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${calls}'\n${claude}\n`);
    chmodSync(bin, 0o755);
    await body({ ...sbx, claudeCalls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n') : []) });
  });
}

function writeCache(home: string, marketplaces: string[], plugins: string[]): void {
  const dir = join(home, '.claude', 'plugins');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'known_marketplaces.json'), JSON.stringify(Object.fromEntries(marketplaces.map((m) => [m, {}]))));
  writeFileSync(join(dir, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: Object.fromEntries(plugins.map((p) => [p, []])) }));
}

describe('installHostPlugins', () => {
  test('adds each marketplace, then installs its plugins', async () => {
    await withClaude('exit 0', async ({ claudeCalls }) => {
      await installHostPlugins('sb', HOST);
      expect(claudeCalls()).toEqual([
        'plugin marketplace add agentika-labs/market',
        'plugin install grepika@agentika --scope user',
        'plugin marketplace add anthropics/claude-plugins-official',
        'plugin install figma@claude-plugins-official --scope user',
      ]);
    });
  });

  test('installs only what the sandbox lacks', async () => {
    await withClaude('exit 0', async ({ home, claudeCalls }) => {
      writeCache(home, ['claude-plugins-official'], ['grepika@agentika']);
      await installHostPlugins('sb', HOST);
      expect(claudeCalls()).toEqual(['plugin install figma@claude-plugins-official --scope user']);
    });
  });

  test('runs no installer when everything is cached', async () => {
    await withClaude('exit 1', async ({ home, claudeCalls }) => {
      writeCache(home, ['agentika', 'claude-plugins-official'], ['grepika@agentika', 'figma@claude-plugins-official']);
      await installHostPlugins('sb', HOST);
      expect(claudeCalls()).toEqual([]);
    });
  });

  test('tries everything, then throws with what the installer said', async () => {
    const claude = `echo "Installing..."
case "$*" in
  *"marketplace add agentika"*) echo "✘ Failed to add marketplace: no access" >&2; echo "fatal: unable to get password from user" >&2; exit 1 ;;
  *"install figma"*) echo "✘ Failed to install" >&2; exit 1 ;;
esac`;
    await withClaude(claude, async ({ claudeCalls }) => {
      const error = await installHostPlugins('sb', HOST).then(() => undefined, (e: unknown) => e as Error);
      expect(error?.message.split('\n')).toEqual([
        'could not add marketplace agentika (agentika-labs/market), needed for grepika@agentika:',
        '  Failed to add marketplace: no access',
        '  fatal: unable to get password from user',
        'could not install plugin figma@claude-plugins-official:',
        '  Failed to install',
        'To launch without a plugin, disable it under enabledPlugins in ~/.claude/settings.json.',
      ]);
      expect(claudeCalls()).not.toContain('plugin install grepika@agentika --scope user');
    });
  });

  test('a marketplace the sandbox cannot reach stays a warning', async () => {
    await withClaude('exit 0', async ({ claudeCalls }) => {
      await installHostPlugins('sb', { enabledPlugins: { 'a@unknown': true } });
      expect(claudeCalls()).toEqual([]);
      expect(launchLogEntries().filter((e) => e.level === 'warning')).toHaveLength(1);
    });
  });
});
