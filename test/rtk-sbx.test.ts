import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLocalSbx } from './local-sbx.js';
import { installRtkPlugin, rtkHookCommand, withRtkHook } from '../src/sbx/rtk-sbx.js';

const OURS = rtkHookCommand('/home/agent/.claude/safe-agent-cli/rtk-plugin');
const KIT = { matcher: '*', hooks: [{ type: 'command', command: '/usr/local/bin/sbx-claude-hook PreToolUse' }] };

describe('withRtkHook', () => {
  test('adds the hook under PreToolUse/Bash and keeps other hooks', () => {
    expect(withRtkHook({ model: 'opus', hooks: { PreToolUse: [KIT], Stop: [] } }, OURS)).toEqual({
      model: 'opus',
      hooks: { PreToolUse: [KIT, { matcher: 'Bash', hooks: [{ type: 'command', command: OURS }] }], Stop: [] },
    });
  });

  test('replaces an earlier rtk hook of ours instead of adding a second one', () => {
    const old = { matcher: 'Bash', hooks: [{ type: 'command', command: rtkHookCommand('/root/.claude/safe-agent-cli/rtk-plugin') }] };
    expect(withRtkHook({ hooks: { PreToolUse: [old, KIT] } }, OURS)).toEqual({
      hooks: { PreToolUse: [KIT, { matcher: 'Bash', hooks: [{ type: 'command', command: OURS }] }] },
    });
  });

  test('removes it without rtk, and the hooks key with it when nothing is left', () => {
    const settings = withRtkHook({ model: 'opus' }, OURS);
    expect(withRtkHook(settings, undefined)).toEqual({ model: 'opus' });
    expect(withRtkHook({ hooks: { PreToolUse: [KIT] } }, undefined)).toEqual({ hooks: { PreToolUse: [KIT] } });
  });

  test('leaves a hand-written rtk hook alone', () => {
    const own = { matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook claude' }] };
    expect(withRtkHook({ hooks: { PreToolUse: [own] } }, undefined)).toEqual({ hooks: { PreToolUse: [own] } });
  });
});

describe('installRtkPlugin', () => {
  const MANIFEST = readFileSync(join(import.meta.dir, '../src/rtk-plugin/.claude-plugin/plugin.json'), 'utf8');

  /** A host rtk that runs `script`, and `install`, which returns the plugin folder, the log and the sbx subcommands used. */
  async function withRtk(
    script: string,
    body: (fake: {
      rtk: string;
      plugin: string;
      install: () => Promise<{ dir: string | undefined; lines: string[]; calls: string[] }>;
    }) => Promise<void>,
  ): Promise<void> {
    await withLocalSbx(async ({ dir, home, takeCalls }) => {
      const rtk = join(dir, 'host-rtk');
      writeFileSync(rtk, script);
      chmodSync(rtk, 0o755);
      const install = async () => {
        const lines: string[] = [];
        const result = await installRtkPlugin('sb', home, rtk, (level, msg) => lines.push(`${level} ${msg}`));
        return { dir: result, lines, calls: takeCalls() };
      };
      await body({ rtk, plugin: join(home, '.claude/safe-agent-cli/rtk-plugin'), install });
    });
  }
  const RUNS = '#!/bin/sh\necho "rtk 1.4.0"\n';

  test('copies the binary into a new sandbox, and needs one call once it is current', async () => {
    await withRtk(RUNS, async ({ rtk, plugin, install }) => {
      const first = await install();
      expect(first.dir).toBe(plugin);
      expect(first.lines).toEqual([`ok rtk: rtk 1.4.0 installed in ${plugin}`]);
      expect(readFileSync(join(plugin, 'bin/rtk'), 'utf8')).toBe(RUNS);
      expect(readFileSync(join(plugin, '.claude-plugin/plugin.json'), 'utf8')).toBe(MANIFEST);
      expect(first.calls).toContain('cp');

      const second = await install();
      expect(second).toEqual({ ...first, calls: ['exec'] });

      writeFileSync(rtk, RUNS.replace('1.4.0', '1.5.0'));
      expect((await install()).lines).toEqual([`ok rtk: rtk 1.5.0 installed in ${plugin}`]);
    });
  });

  test('replaces an old plugin.json it may not write to, and removes the hooks folder', async () => {
    await withRtk(RUNS, async ({ plugin, install }) => {
      mkdirSync(join(plugin, 'hooks'), { recursive: true });
      mkdirSync(join(plugin, '.claude-plugin'));
      writeFileSync(join(plugin, '.claude-plugin/plugin.json'), '{}', { mode: 0o444 });
      await install();
      expect(readFileSync(join(plugin, '.claude-plugin/plugin.json'), 'utf8')).toBe(MANIFEST);
      expect(existsSync(join(plugin, 'hooks'))).toBe(false);
    });
  });

  test('warns with the reason about a binary that does not run, copied now or before', async () => {
    await withRtk('#!/bin/sh\necho "wrong CPU" >&2\nexit 126\n', async ({ rtk, install }) => {
      for (let i = 0; i < 2; i++) {
        const { dir, lines } = await install();
        expect(dir).toBeUndefined();
        expect(lines).toEqual([`warning rtk: ${rtk} does not run in the sandbox, which gets no rtk: wrong CPU`]);
      }
    });
  });
});
