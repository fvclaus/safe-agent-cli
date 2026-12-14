import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  managedSettingsFiles,
  readManagedBwrapPaths,
  verifyManagedBwrapPathOrExit,
} from '../src/managed-bwrap-path.js';

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

describe('managed sandbox.bwrapPath', () => {
  let dir: string;
  let shim: string;
  let lines: string[];
  const log = (msg: string) => lines.push(msg);
  const exit = (code: number): never => {
    throw new Exit(code);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'managed-'));
    shim = join(dir, 'shim-bwrap');
    writeFileSync(shim, '');
    lines = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function writeMain(content: string): void {
    writeFileSync(join(dir, 'managed-settings.json'), content);
  }
  function writeDropIn(name: string, content: string): void {
    mkdirSync(join(dir, 'managed-settings.d'), { recursive: true });
    writeFileSync(join(dir, 'managed-settings.d', name), content);
  }
  const bwrapPathDoc = (p: string) => JSON.stringify({ sandbox: { bwrapPath: p } });

  function verify(): number | undefined {
    try {
      verifyManagedBwrapPathOrExit(shim, log, dir, exit);
      return undefined;
    } catch (e) {
      if (e instanceof Exit) return e.code;
      throw e;
    }
  }

  test('lists the main file first, then the .json drop-ins in name order', () => {
    writeDropIn('b.json', '{}');
    writeDropIn('a.json', '{}');
    writeDropIn('notes.txt', '');
    writeMain('{}');
    expect(managedSettingsFiles(dir)).toEqual([
      join(dir, 'managed-settings.json'),
      join(dir, 'managed-settings.d', 'a.json'),
      join(dir, 'managed-settings.d', 'b.json'),
    ]);
  });

  test('lists nothing when the folder holds no managed settings', () => {
    expect(managedSettingsFiles(join(dir, 'missing'))).toEqual([]);
  });

  test('reports a document it cannot parse and reads the others', () => {
    writeMain('{ not json');
    writeDropIn('a.json', bwrapPathDoc('/x/bwrap'));
    const unreadable: string[] = [];
    const found = readManagedBwrapPaths(managedSettingsFiles(dir), (file) => unreadable.push(file));
    expect(found).toEqual([{ file: join(dir, 'managed-settings.d', 'a.json'), bwrapPath: '/x/bwrap' }]);
    expect(unreadable).toEqual([join(dir, 'managed-settings.json')]);
  });

  test('passes when a drop-in points at the shim', () => {
    writeMain(JSON.stringify({ permissions: {} }));
    writeDropIn('safe-agent-cli.json', bwrapPathDoc(shim));
    expect(verify()).toBeUndefined();
    expect(lines.join('\n')).toContain('OK:');
  });

  test('passes when the setting reaches the shim through a symlink', () => {
    const link = join(dir, 'link-bwrap');
    symlinkSync(shim, link);
    writeMain(bwrapPathDoc(link));
    expect(verify()).toBeUndefined();
  });

  test('stops with the fix when nothing sets bwrapPath', () => {
    expect(verify()).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain('ERROR:');
    expect(out).toContain('no managed settings document sets sandbox.bwrapPath');
    expect(out).toContain(`sudo tee ${join(dir, 'managed-settings.d', 'safe-agent-cli.json')}`);
    expect(out).toContain(bwrapPathDoc(shim));
  });

  test('stops when another document points somewhere else', () => {
    writeMain(bwrapPathDoc('/usr/bin/bwrap'));
    writeDropIn('safe-agent-cli.json', bwrapPathDoc(shim));
    expect(verify()).toBe(1);
    expect(lines.join('\n')).toContain(`${join(dir, 'managed-settings.json')} sets sandbox.bwrapPath to /usr/bin/bwrap`);
  });

  test('stops when a managed document cannot be read', () => {
    writeMain('{ not json');
    writeDropIn('safe-agent-cli.json', bwrapPathDoc(shim));
    expect(verify()).toBe(1);
    expect(lines.join('\n')).toContain('unreadable:');
  });
});
