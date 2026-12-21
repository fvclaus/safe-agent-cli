import { describe, expect, test } from 'bun:test';
import { rtkHookCommand, withRtkHook } from '../src/sbx/rtk-sbx.js';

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
