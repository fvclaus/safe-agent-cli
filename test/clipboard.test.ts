import { describe, expect, test } from 'bun:test';
import { type ClipboardRunner, clipboardCandidates, copyToClipboard } from '../src/clipboard.js';

describe('clipboardCandidates', () => {
  test('pbcopy on macOS', () => {
    expect(clipboardCandidates({}, 'darwin')).toEqual([['pbcopy']]);
  });

  test('wl-copy under Wayland, then the X11 programs', () => {
    expect(clipboardCandidates({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }, 'linux').map((argv) => argv[0]))
      .toEqual(['wl-copy', 'xclip', 'xsel']);
  });

  test('the X11 programs under X11 only', () => {
    expect(clipboardCandidates({ DISPLAY: ':0' }, 'linux')).toEqual([
      ['xclip', '-selection', 'clipboard'],
      ['xsel', '--clipboard', '--input'],
    ]);
  });

  test('nothing without a graphical session', () => {
    expect(clipboardCandidates({}, 'linux')).toEqual([]);
  });
});

describe('copyToClipboard', () => {
  const x11 = { DISPLAY: ':0' };

  function runner(outcomes: Record<string, ReturnType<ClipboardRunner>>): { run: ClipboardRunner; calls: [string[], string][] } {
    const calls: [string[], string][] = [];
    return {
      calls,
      run: (argv, input) => {
        calls.push([argv, input]);
        return outcomes[argv[0]!] ?? { missing: true };
      },
    };
  }

  test('uses the first program that is installed', () => {
    const { run, calls } = runner({ xsel: { missing: false } });
    expect(copyToClipboard('rm /x', x11, 'linux', run)).toEqual({ ok: true, tool: 'xsel' });
    expect(calls).toEqual([
      [['xclip', '-selection', 'clipboard'], 'rm /x'],
      [['xsel', '--clipboard', '--input'], 'rm /x'],
    ]);
  });

  test('falls through a failing program and reports every failure', () => {
    const { run } = runner({
      xclip: { missing: false, failure: 'xclip exited with 1' },
      xsel: { missing: false, failure: 'xsel exited with 1' },
    });
    expect(copyToClipboard('x', x11, 'linux', run)).toEqual({ ok: false, reason: 'xclip exited with 1; xsel exited with 1' });
  });

  test('names the programs when none is installed', () => {
    expect(copyToClipboard('x', x11, 'linux', runner({}).run)).toEqual({
      ok: false,
      reason: 'none of xclip, xsel is installed',
    });
    expect(copyToClipboard('x', {}, 'darwin', runner({}).run)).toEqual({ ok: false, reason: 'pbcopy is not installed' });
  });

  test('needs a graphical session on Linux', () => {
    const { run, calls } = runner({});
    expect(copyToClipboard('x', {}, 'linux', run)).toEqual({
      ok: false,
      reason: 'no graphical session (neither WAYLAND_DISPLAY nor DISPLAY is set)',
    });
    expect(calls).toEqual([]);
  });
});
