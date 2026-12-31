import { describe, expect, test } from 'bun:test';
import { notifyHookRegistrations, sandboxHookUrl, withNotifyHooks } from '../src/notify/hooks.js';
import { pluginInstallPlan } from '../src/sbx/lifecycle/plugins.js';
import {
  applySettingsPlan,
  buildSettingsPatch,
  emptySettingsPlan,
  mergeSettingsPatch,
} from '../src/sbx/lifecycle/settings-plan.js';

const PORT = 23014;
const URL = sandboxHookUrl(PORT);
const ALL = notifyHookRegistrations(URL, []);
const ours = { type: 'http', url: URL, timeout: 2 };

describe('buildSettingsPatch', () => {
  test('carries statusLine over verbatim together with the other synced keys', () => {
    const statusLine = { type: 'command', command: 'node ~/shared/statusline.ts', padding: 0, refreshInterval: 5 };
    const { patch, applied } = buildSettingsPatch({ model: 'm', statusLine, permissions: { allow: ['x'] } });
    expect(patch).toEqual({ model: 'm', statusLine });
    expect(applied).toEqual(['model', 'statusLine']);
  });

  test('leaves statusLine out when the host has none', () => {
    expect(buildSettingsPatch({ model: 'm' }).applied).toEqual(['model']);
  });

  test('carries crossSessionInbound over, so the sandbox accepts messages like the host does', () => {
    expect(buildSettingsPatch({ crossSessionInbound: 'accept', permissions: {} }).patch).toEqual({ crossSessionInbound: 'accept' });
  });

  test('carries outputStyle, autoMemoryEnabled and tui over, a false value included', () => {
    const synced = { outputStyle: 'Concise', autoMemoryEnabled: false, tui: 'fullscreen' };
    const { patch, applied } = buildSettingsPatch({ ...synced, autoCompactEnabled: true });
    expect(patch).toEqual(synced);
    expect(applied).toEqual(['outputStyle', 'autoMemoryEnabled', 'tui']);
  });
});

describe('mergeSettingsPatch', () => {
  test('keeps sandbox-only plugins and lets the host win on shared ones', () => {
    const merged = mergeSettingsPatch(
      { theme: 'dark', model: 'old', enabledPlugins: { 'context7@official': true, 'figma@official': false } },
      { model: 'new', enabledPlugins: { 'figma@official': true } },
    );
    expect(merged).toEqual({
      theme: 'dark',
      model: 'new',
      enabledPlugins: { 'context7@official': true, 'figma@official': true },
    });
  });

  test('enables and installs directory plugins under the official marketplace', () => {
    const host = { enabledPlugins: { 'context7@anthropic-plugin-directory': true } };
    expect(mergeSettingsPatch({ enabledPlugins: { 'context7@anthropic-plugin-directory': true } }, host)).toEqual({
      enabledPlugins: { 'context7@claude-plugins-official': true },
    });
    const plan = pluginInstallPlan(host);
    expect(plan.plugins).toEqual(['context7@claude-plugins-official']);
    expect(plan.warnings).toEqual([]);
  });
});

describe('applySettingsPlan', () => {
  test('folds the host patch and the relay hooks into one write', () => {
    const plan = { ...emptySettingsPlan(URL), patch: { model: 'new' }, applied: ['model'], hooks: ALL };
    const next = applySettingsPlan({ theme: 'dark', model: 'old' }, plan) as Record<string, unknown>;
    expect(next['theme']).toBe('dark');
    expect(next['model']).toBe('new');
    expect((next['hooks'] as Record<string, unknown>)['Notification']).toEqual([{ hooks: [ours] }]);
  });

  test('turns the session survey off, whatever the sandbox has', () => {
    expect(applySettingsPlan({ feedbackSurveyRate: 0.5 }, emptySettingsPlan(URL))).toEqual({ feedbackSurveyRate: 0 });
  });

  test('removes the relay hooks with an empty registration list', () => {
    const withOurs = applySettingsPlan({}, { ...emptySettingsPlan(URL), hooks: ALL }) as Record<string, unknown>;
    expect(applySettingsPlan(withOurs, emptySettingsPlan(URL))).toEqual({ feedbackSurveyRate: 0 });
  });

  test('returns null when the file already matches the plan', () => {
    const plan = { ...emptySettingsPlan(URL), patch: { model: 'm' }, applied: ['model'], hooks: ALL };
    const once = applySettingsPlan({}, plan) as Record<string, unknown>;
    expect(applySettingsPlan(once, plan)).toBeNull();
    const hostOnly = { ...emptySettingsPlan(URL), patch: { model: 'm' }, applied: ['model'] };
    expect(applySettingsPlan({ model: 'm', feedbackSurveyRate: 0 }, hostOnly)).toBeNull();
  });
});

describe('withNotifyHooks', () => {
  const foreign = { type: 'command', command: 'bash ~/.claude/hooks/notify.sh' };
  const hooksOf = (settings: Record<string, unknown> | null): Record<string, unknown> => {
    if (!settings) throw new Error('expected changed settings');
    return settings['hooks'] as Record<string, unknown>;
  };

  test('adds one hook per event to settings without hooks', () => {
    const next = withNotifyHooks({ model: 'opus' }, URL, ALL);
    expect(next?.['model']).toBe('opus');
    expect(Object.keys(hooksOf(next)).sort()).toEqual(ALL.map((r) => r.event).sort());
    expect(hooksOf(next)['Notification']).toEqual([{ hooks: [ours] }]);
  });

  test('keeps hooks from elsewhere, in front of ours', () => {
    const next = withNotifyHooks({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [foreign] }] } }, URL, ALL);
    expect(hooksOf(next)['PreToolUse']).toEqual([{ matcher: 'Bash', hooks: [foreign] }, { hooks: [ours] }]);
  });

  test('replaces the handlers of another relay port instead of duplicating them', () => {
    const otherUrl = sandboxHookUrl(PORT + 3);
    const withOther = withNotifyHooks({}, otherUrl, notifyHookRegistrations(otherUrl, [])) as Record<string, unknown>;
    const swapped = withNotifyHooks(withNotifyHooks(withOther, otherUrl, []) ?? withOther, URL, ALL);
    expect(hooksOf(swapped)['Notification']).toEqual([{ hooks: [ours] }]);
  });

  test('is idempotent: a second pass changes nothing', () => {
    const once = withNotifyHooks({}, URL, ALL) as Record<string, unknown>;
    expect(withNotifyHooks(once, URL, ALL)).toBeNull();
  });

  test("removes only its own handlers, keeping a group's other handlers", () => {
    const settings = { hooks: { Stop: [{ hooks: [foreign] }], PreToolUse: [{ hooks: [foreign, ours] }, { hooks: [ours] }] } };
    expect(withNotifyHooks(settings, URL, [])).toEqual({ hooks: { Stop: [{ hooks: [foreign] }], PreToolUse: [{ hooks: [foreign] }] } });
  });

  test('drops the hooks key once nothing is left', () => {
    const withOurs = withNotifyHooks({ model: 'opus' }, URL, ALL) as Record<string, unknown>;
    expect(withNotifyHooks(withOurs, URL, [])).toEqual({ model: 'opus' });
  });

  test('returns null when nothing of ours is there to remove', () => {
    expect(withNotifyHooks({ hooks: { Stop: [{ hooks: [foreign] }] } }, URL, [])).toBeNull();
    expect(withNotifyHooks({}, URL, [])).toBeNull();
  });

  test('leaves a malformed hooks value alone', () => {
    expect(withNotifyHooks({ hooks: 'nope' }, URL, ALL)).toBeNull();
  });
});

describe('pluginInstallPlan', () => {
  test('resolves declared and official marketplaces for enabled plugins', () => {
    const plan = pluginInstallPlan({
      enabledPlugins: { 'grepika@agentika': true, 'figma@claude-plugins-official': true, 'off@agentika': false },
      extraKnownMarketplaces: { agentika: { source: { source: 'github', repo: 'agentika-labs/market' } } },
    });
    expect(plan.plugins).toEqual(['grepika@agentika', 'figma@claude-plugins-official']);
    expect(plan.marketplaces).toEqual([
      { name: 'agentika', source: 'agentika-labs/market' },
      { name: 'claude-plugins-official', source: 'anthropics/claude-plugins-official' },
    ]);
    expect(plan.warnings).toEqual([]);
  });

  test('drops plugins whose marketplace is undeclared or a host path', () => {
    const plan = pluginInstallPlan({
      enabledPlugins: { 'a@unknown': true, 'b@local': true, 'c@git': true },
      extraKnownMarketplaces: {
        local: { source: { source: 'directory', path: '/home/me/market' } },
        git: { source: { source: 'git', url: 'https://example.com/m.git' } },
      },
    });
    expect(plan.plugins).toEqual(['c@git']);
    expect(plan.marketplaces).toEqual([{ name: 'git', source: 'https://example.com/m.git' }]);
    expect(plan.warnings).toHaveLength(2);
  });

  test('returns an empty plan without enabledPlugins', () => {
    expect(pluginInstallPlan({ model: 'm' })).toEqual({ marketplaces: [], plugins: [], warnings: [] });
  });
});
