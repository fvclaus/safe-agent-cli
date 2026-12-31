import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveMicrophoneConsent } from '../src/sbx/microphone-consent.js';
import { microphoneKey, type MicrophoneChoice } from '../src/sbx/microphone-prompt.js';
import { loadVoiceModule, unloadLeftoverVoiceModule } from '../src/sbx/voice.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'microphone-test-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('resolveMicrophoneConsent', () => {
  let asked: number;
  beforeEach(() => {
    asked = 0;
  });

  const statePath = () => join(dir, 'state.json');
  const resolve = (choice: MicrophoneChoice, { interactive = true, available = true } = {}) =>
    resolveMicrophoneConsent({
      statePath: statePath(),
      interactive,
      voiceAvailable: async () => available,
      prompt: async () => {
        asked++;
        return choice;
      },
      log: () => undefined,
    });

  test.each([['share', true], ['decline', false]] as const)('%s is remembered, also without a terminal', async (choice, shared) => {
    expect(await resolve(choice)).toBe(shared);
    expect(await resolve('abort')).toBe(shared);
    expect(await resolve('abort', { interactive: false })).toBe(shared);
    expect(asked).toBe(1);
  });

  test('without an answer and a terminal, or when voice would not work, nothing is shared, asked or saved', async () => {
    expect(await resolve('share', { interactive: false })).toBe(false);
    expect(await resolve('share', { available: false })).toBe(false);
    expect(asked).toBe(0);
    expect(existsSync(statePath())).toBe(false);
  });

  test('Esc stops the launch and saves nothing', async () => {
    await expect(resolve('abort')).rejects.toThrow('aborted');
    expect(existsSync(statePath())).toBe(false);
  });

  test('only y shares; Enter does nothing', () => {
    expect(microphoneKey('y', {})).toBe('share');
    expect(microphoneKey('n', {})).toBe('decline');
    expect(microphoneKey('', { escape: true })).toBe('abort');
    expect(microphoneKey('c', { ctrl: true })).toBe('abort');
    expect(microphoneKey('', { return: true })).toBeUndefined();
  });
});

describe('unloadLeftoverVoiceModule', () => {
  const saved = { PATH: process.env['PATH'], XDG_STATE_HOME: process.env['XDG_STATE_HOME'] };
  /** A `pactl` whose sound server is the file `modules`, one module per line. */
  beforeEach(() => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(dir, 'modules'), '');
    writeFileSync(
      join(bin, 'pactl'),
      `#!/bin/sh
case "$1" in
  list) cat '${dir}/modules' ;;
  load-module) shift; name=$1; shift; printf '7\\t%s\\t%s\\n' "$name" "$*" >> '${dir}/modules'; echo 7 ;;
  unload-module) grep -v "^$2	" '${dir}/modules' > '${dir}/rest'; mv '${dir}/rest' '${dir}/modules' ;;
esac
`,
      { mode: 0o755 },
    );
    process.env['PATH'] = `${bin}:${saved.PATH}`;
    process.env['XDG_STATE_HOME'] = join(dir, 'state');
  });
  afterEach(() => {
    process.env['PATH'] = saved.PATH;
    if (saved.XDG_STATE_HOME === undefined) delete process.env['XDG_STATE_HOME'];
    else process.env['XDG_STATE_HOME'] = saved.XDG_STATE_HOME;
  });
  const modules = () => readFileSync(join(dir, 'modules'), 'utf8');

  test("unloads the module a crashed hub left behind, but not the user's own", async () => {
    await loadVoiceModule(23013, () => undefined);
    expect(modules()).toContain('port=23013');
    await unloadLeftoverVoiceModule(23013, () => undefined);
    expect(modules()).toBe('');

    const own = '9\tmodule-native-protocol-tcp\tport=23013\n';
    writeFileSync(join(dir, 'modules'), own);
    await unloadLeftoverVoiceModule(23013, () => undefined);
    expect(modules()).toBe(own);
  });
});
