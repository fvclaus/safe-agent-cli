import { describe, expect, test } from 'bun:test';
import { parseUserSettings, userSettingsPath } from '../src/user-settings.js';
import { hasRtkHook } from '../src/rtk.js';

describe('userSettingsPath', () => {
  test('defaults to ~/.config/safe-agent-cli/settings.json', () => {
    expect(userSettingsPath({}, '/home/u')).toBe('/home/u/.config/safe-agent-cli/settings.json');
  });

  test('respects XDG_CONFIG_HOME', () => {
    expect(userSettingsPath({ XDG_CONFIG_HOME: '/xdg' }, '/home/u'))
      .toBe('/xdg/safe-agent-cli/settings.json');
  });

  test('ignores an empty XDG_CONFIG_HOME', () => {
    expect(userSettingsPath({ XDG_CONFIG_HOME: '  ' }, '/home/u'))
      .toBe('/home/u/.config/safe-agent-cli/settings.json');
  });
});

describe('parseUserSettings', () => {
  test('empty object yields defaults with no issues', () => {
    const r = parseUserSettings('{}');
    expect(r.settings).toEqual({ checkRtk: false, sbxClipboard: true, notifications: true, notifyTimeoutSeconds: 30, notifyImmediate: [], notifyDebug: false });
    expect(r.settings.claudeFragmentsDir).toBeUndefined();
    expect(r.errors).toEqual([]);
  });

  test('reads checkRtk: true', () => {
    const r = parseUserSettings('{"checkRtk": true}');
    expect(r.settings.checkRtk).toBe(true);
    expect(r.errors).toEqual([]);
  });

  test('malformed JSON is an error, not a silent default', () => {
    const r = parseUserSettings('{"checkRtk": tru');
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('invalid JSON');
  });

  test('non-object JSON is an error', () => {
    for (const content of ['[]', '"checkRtk"', 'null', 'true']) {
      expect(parseUserSettings(content).errors).toEqual(['must be a JSON object']);
    }
  });

  test('non-boolean checkRtk is an error', () => {
    const r = parseUserSettings('{"checkRtk": "true"}');
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('"checkRtk" must be a boolean');
  });

  test('unrecognized key is an error (typo protection for opt-in settings)', () => {
    const r = parseUserSettings('{"checkRTK": true}');
    expect(r.settings.checkRtk).toBe(false);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('checkRTK');
  });

  test('reads claudeFragmentsDir', () => {
    const r = parseUserSettings('{"claudeFragmentsDir": "~/shared/claude/fragments"}');
    expect(r.settings.claudeFragmentsDir).toBe('~/shared/claude/fragments');
    expect(r.errors).toEqual([]);
  });

  test('non-string claudeFragmentsDir is an error', () => {
    const r = parseUserSettings('{"claudeFragmentsDir": 123}');
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('"claudeFragmentsDir" must be a non-empty string');
  });

  test('empty-string claudeFragmentsDir is an error', () => {
    const r = parseUserSettings('{"claudeFragmentsDir": "  "}');
    expect(r.errors).toHaveLength(1);
  });

  test('reads sbxSymlinkScanExcludeDirs', () => {
    const r = parseUserSettings('{"sbxSymlinkScanExcludeDirs": ["coverage", ".turbo"]}');
    expect(r.settings.sbxSymlinkScanExcludeDirs).toEqual(['coverage', '.turbo']);
    expect(r.errors).toEqual([]);
  });

  test('non-array sbxSymlinkScanExcludeDirs is an error', () => {
    const r = parseUserSettings('{"sbxSymlinkScanExcludeDirs": "coverage"}');
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('"sbxSymlinkScanExcludeDirs" must be an array');
  });

  test('sbxSymlinkScanExcludeDirs with a non-string entry is an error', () => {
    const r = parseUserSettings('{"sbxSymlinkScanExcludeDirs": ["coverage", 5]}');
    expect(r.errors).toHaveLength(1);
  });

  test('reads defaultClaudeModel verbatim', () => {
    for (const model of ['opus', 'claude-opus-5-5[1m]']) {
      const r = parseUserSettings(JSON.stringify({ defaultClaudeModel: model }));
      expect(r.settings.defaultClaudeModel).toBe(model);
      expect(r.errors).toEqual([]);
    }
  });

  test('defaultClaudeModel is unset by default', () => {
    expect(parseUserSettings('{}').settings.defaultClaudeModel).toBeUndefined();
  });

  test('non-string or empty defaultClaudeModel is an error', () => {
    for (const content of ['{"defaultClaudeModel": 5}', '{"defaultClaudeModel": null}', '{"defaultClaudeModel": "  "}']) {
      const r = parseUserSettings(content);
      expect(r.errors).toHaveLength(1);
      expect(r.errors[0]).toContain('"defaultClaudeModel" must be a non-empty string');
    }
  });

  test('reads the sbx-claude-code keys', () => {
    const r = parseUserSettings(JSON.stringify({
      sbxDockerfile: '~/sbx/Dockerfile',
      sbxNetworkAllow: ['*.npmjs.org', 'github.com'],
      sbxCopyFiles: ['~/shared-work/claude/statusline.ts'],
    }));
    expect(r.errors).toEqual([]);
    expect(r.settings).toMatchObject({
      sbxDockerfile: '~/sbx/Dockerfile',
      sbxNetworkAllow: ['*.npmjs.org', 'github.com'],
      sbxCopyFiles: ['~/shared-work/claude/statusline.ts'],
    });
  });

  test('sbxClipboard can be turned off', () => {
    expect(parseUserSettings('{"sbxClipboard": false}').settings.sbxClipboard).toBe(false);
    expect(parseUserSettings('{"sbxClipboard": "no"}').errors).toHaveLength(1);
  });

  test('sbxMemory and sbxCpus accept what sbx create does', () => {
    const r = parseUserSettings('{"sbxMemory": "8g", "sbxCpus": 6}');
    expect(r.errors).toEqual([]);
    expect(r.settings).toMatchObject({ sbxMemory: '8g', sbxCpus: 6 });
    for (const memory of ['8', '8gb', '1.5g', '256m', '0g', 8]) {
      expect(parseUserSettings(JSON.stringify({ sbxMemory: memory })).errors).toHaveLength(1);
    }
    for (const cpus of [0, 1.5, -1, '4']) {
      expect(parseUserSettings(JSON.stringify({ sbxCpus: cpus })).errors).toHaveLength(1);
    }
  });

  test('sbxCopyFiles entries must start with ~/', () => {
    for (const value of [['/home/me/x'], ['x'], '~/x']) {
      const r = parseUserSettings(JSON.stringify({ sbxCopyFiles: value }));
      expect(r.errors).toHaveLength(1);
      expect(r.errors[0]).toContain('"sbxCopyFiles" must be an array of paths starting with "~/"');
    }
  });

  test('notifications default to on, 30 s, nothing immediate, no debug', () => {
    expect(parseUserSettings('{}').settings).toMatchObject({
      notifications: true,
      notifyTimeoutSeconds: 30,
      notifyImmediate: [],
      notifyDebug: false,
    });
  });

  test('reads the notification keys', () => {
    const r = parseUserSettings('{"notifications": false, "notifyTimeoutSeconds": 0, "notifyImmediate": ["finished", "permission", "finished"], "notifyDebug": true}');
    expect(r.errors).toEqual([]);
    expect(r.settings).toMatchObject({ notifications: false, notifyTimeoutSeconds: 0, notifyImmediate: ['finished', 'permission'], notifyDebug: true });
  });

  test('malformed notification keys are errors', () => {
    for (const content of ['{"notifications": "yes"}', '{"notifyTimeoutSeconds": -1}', '{"notifyImmediate": ["later"]}', '{"notifyDebug": 1}']) {
      expect(parseUserSettings(content).errors).toHaveLength(1);
    }
  });

  test('empty sbxDockerfile or sbxNetworkAllow entries are errors', () => {
    expect(parseUserSettings('{"sbxDockerfile": ""}').errors).toHaveLength(1);
    expect(parseUserSettings('{"sbxNetworkAllow": ["ok", ""]}').errors).toHaveLength(1);
  });

  test('$schema is tolerated silently', () => {
    const r = parseUserSettings('{"$schema": "x", "checkRtk": true}');
    expect(r.errors).toEqual([]);
    expect(r.settings.checkRtk).toBe(true);
  });
});

describe('hasRtkHook', () => {
  const withCommand = (command: string) => ({
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] },
  });

  test('finds the hook rtk init -g installs', () => {
    expect(hasRtkHook(withCommand('rtk hook claude'))).toBe(true);
  });

  test('tolerates surrounding whitespace in the command', () => {
    expect(hasRtkHook(withCommand(' rtk hook claude '))).toBe(true);
  });

  test('finds the hook among unrelated PreToolUse entries', () => {
    const settings = {
      hooks: {
        PreToolUse: [
          { matcher: 'Read|Grep', hooks: [{ type: 'command', command: 'other.sh' }] },
          { hooks: [{ type: 'command', command: 'rtk hook claude' }] },
        ],
      },
    };
    expect(hasRtkHook(settings)).toBe(true);
  });

  test('finds the rtk-hook-worktree-safe.sh wrapper under any path', () => {
    expect(hasRtkHook(withCommand('bash ~/shared-work/claude/hooks/rtk-hook-worktree-safe.sh'))).toBe(true);
    expect(hasRtkHook(withCommand('/opt/hooks/rtk-hook-worktree-safe.sh'))).toBe(true);
    expect(hasRtkHook(withCommand('bash "/my hooks/x/rtk-hook-worktree-safe.sh"'))).toBe(true);
    expect(hasRtkHook(withCommand("bash '/hooks/rtk-hook-worktree-safe.sh'"))).toBe(true);
  });

  test('rejects scripts whose name only contains the wrapper name', () => {
    expect(hasRtkHook(withCommand('bash ~/hooks/rtk-hook-worktree-safe.sh.bak'))).toBe(false);
    expect(hasRtkHook(withCommand('bash ~/hooks/my-rtk-hook-worktree-safe.sh'))).toBe(false);
  });

  test('rejects a different rtk command', () => {
    expect(hasRtkHook(withCommand('rtk gain'))).toBe(false);
  });

  test('rejects settings without hooks', () => {
    expect(hasRtkHook({})).toBe(false);
    expect(hasRtkHook({ hooks: {} })).toBe(false);
    expect(hasRtkHook({ hooks: { PostToolUse: [] } })).toBe(false);
  });

  test('rejects non-object input', () => {
    expect(hasRtkHook(null)).toBe(false);
    expect(hasRtkHook('rtk hook claude')).toBe(false);
    expect(hasRtkHook([])).toBe(false);
  });

  test('tolerates malformed hook entries', () => {
    const settings = { hooks: { PreToolUse: [null, 'x', { hooks: 'not-an-array' }, { hooks: [null] }] } };
    expect(hasRtkHook(settings)).toBe(false);
  });
});
