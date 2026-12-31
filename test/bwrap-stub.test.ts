import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  bwrapStubContent,
  bwrapStubDir,
  inspectPath,
  managedSettingsFiles,
  readManagedBwrapPaths,
  rootOnlyFolderProblems,
  verifyBwrapStubOrExit,
  type PathInfo,
} from '../src/bwrap-stub.js';
import { type Log } from '../src/launch-log.js';
import { plainLines } from '../src/reporting/plain.js';

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

describe('bwrap stub', () => {
  let tmp: string;
  let shim: string;
  let root: string;
  let managedDir: string;
  let lines: string[];
  let commands: string[];
  // The tests cannot create root-owned files, so ownership and mode come from
  // here: root-only by default, overridden per path.
  let overrides: Map<string, Partial<PathInfo>>;
  const inspect = (p: string): PathInfo | undefined => {
    const real = inspectPath(p);
    if (real === undefined) return undefined;
    return { ...real, uid: 0, mode: 0o755, ...overrides.get(p) };
  };
  const log: Log = (level, msg, options) => {
    lines.push(plainLines(level, msg).join('\n'));
    if (options?.command) commands.push(msg);
  };
  const exit = (code: number): never => {
    throw new Exit(code);
  };

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'bwrap-stub-')));
    shim = join(tmp, 'checkout', 'src', 'bin', 'bwrap');
    mkdirSync(dirname(shim), { recursive: true });
    writeFileSync(shim, '');
    root = join(tmp, 'opt', 'safe-agent-cli');
    managedDir = join(tmp, 'etc', 'claude-code');
    lines = [];
    commands = [];
    overrides = new Map();
    removeSucceeds = true;
    isInteractive = true;
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const stubDir = () => bwrapStubDir(shim, root);
  const stub = () => join(stubDir(), 'bwrap');
  function installStub(content = bwrapStubContent(shim)): void {
    mkdirSync(stubDir(), { recursive: true });
    writeFileSync(stub(), content);
  }
  function writeManaged(content: string): void {
    mkdirSync(managedDir, { recursive: true });
    writeFileSync(join(managedDir, 'managed-settings.json'), content);
  }
  let removed: string[];
  let isInteractive: boolean;
  let removeSucceeds: boolean;
  const removeAsRoot = (file: string): boolean => {
    removed.push(file);
    if (removeSucceeds) rmSync(file);
    return removeSucceeds;
  };
  function writeDropIn(name: string, content: string): string {
    const file = join(managedDir, 'managed-settings.d', name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return file;
  }
  function verify(): string | number {
    removed = [];
    try {
      return verifyBwrapStubOrExit(shim, log, { root, managedDir, inspect, isInteractive, removeAsRoot, exit });
    } catch (e) {
      if (e instanceof Exit) return e.code;
      throw e;
    }
  }

  test('names the stub folder after the checkout path', () => {
    expect(bwrapStubDir('/home/a b/work/safe-agent-cli/src/bin/bwrap', '/opt/x')).toBe(
      '/opt/x/home-a-b-work-safe-agent-cli',
    );
  });

  test('the stub execs the shim with its arguments, quoting the path', () => {
    expect(bwrapStubContent("/it's/src/bin/bwrap")).toContain(`exec '/it'\\''s/src/bin/bwrap' "$@"\n`);
    expect(bwrapStubContent('/x/src/bin/bwrap').startsWith('#!/bin/sh\n')).toBe(true);
  });

  test('passes with a root-only stub that execs the shim, and returns its folder', () => {
    installStub();
    expect(verify()).toBe(stubDir());
    expect(lines.join('\n')).toContain('OK:');
  });

  test('stops with the install commands when the stub is missing', () => {
    expect(verify()).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain(`${stub()} does not exist`);
    expect(out).toContain(`sudo install -d -o root -g root -m 0755 '${root}' '${stubDir()}'`);
    const tee = ` | sudo tee '${stub()}' >/dev/null`;
    const install = lines.flatMap((l) => l.split('\n')).find((l) => l.endsWith(tee));
    if (install === undefined) throw new Error(`no line ending in${tee}`);
    const printed = spawnSync('sh', ['-c', install.slice('ERROR: '.length, -tee.length)], { encoding: 'utf8' });
    expect(printed.stdout).toBe(bwrapStubContent(shim));
    expect(out).toContain(`sudo chmod 0755 '${stub()}'`);
    expect(commands).toHaveLength(3);
    expect(commands[0]).toStartWith('sudo install -d ');
    expect(commands[1]).toEndWith(tee);
    expect(commands[2]).toBe(`sudo chmod 0755 '${stub()}'`);
  });

  test('stops when the stub execs something else', () => {
    installStub('#!/bin/sh\nexec /elsewhere "$@"\n');
    expect(verify()).toBe(1);
    expect(lines.join('\n')).toContain("does not exec this checkout's shim");
  });

  test('stops when the stub is not root-owned', () => {
    installStub();
    overrides.set(stub(), { uid: 1000 });
    expect(verify()).toBe(1);
    expect(lines.join('\n')).toContain(`${stub()} is owned by uid 1000, not root`);
  });

  test('stops when the stub is writable by others or not runnable by them', () => {
    installStub();
    overrides.set(stub(), { mode: 0o750 });
    expect(verify()).toBe(1);
    expect(lines.join('\n')).toContain('not readable and runnable by others');
    lines = [];
    overrides.set(stub(), { mode: 0o757 });
    expect(verify()).toBe(1);
    expect(lines.join('\n')).toContain('writable by group or others');
  });

  test('stops when the stub is a symlink', () => {
    mkdirSync(stubDir(), { recursive: true });
    writeFileSync(join(tmp, 'real-stub'), bwrapStubContent(shim));
    symlinkSync(join(tmp, 'real-stub'), stub());
    expect(verify()).toBe(1);
    expect(lines.join('\n')).toContain('is not a regular file');
  });

  test('stops when a folder above the stub is not root-only', () => {
    installStub();
    overrides.set(tmp, { uid: 1000 });
    overrides.set(dirname(tmp), { mode: 0o1777 });
    expect(verify()).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain(`${tmp} is owned by uid 1000, not root`);
    expect(out).toContain(`${dirname(tmp)} is writable by group or others (mode 1777)`);
  });

  test('judges the real folders behind a symlinked folder, not the link', () => {
    const realDir = join(tmp, 'real');
    mkdirSync(realDir);
    const link = join(tmp, 'link');
    symlinkSync(realDir, link);
    expect(rootOnlyFolderProblems(link, inspect)).toEqual([]);
    overrides.set(realDir, { uid: 1000 });
    expect(rootOnlyFolderProblems(link, inspect)).toEqual([`${realDir} is owned by uid 1000, not root`]);
  });

  test('stops when managed settings set sandbox.bwrapPath', () => {
    installStub();
    writeManaged(JSON.stringify({ sandbox: { bwrapPath: shim } }));
    expect(verify()).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain(`managed-settings.json sets sandbox.bwrapPath to ${shim}`);
    expect(out).not.toContain('sudo tee');
  });

  test("removes safe-agent-cli's own bwrapPath drop-in and launches", () => {
    installStub();
    const dropIn = writeDropIn('safe-agent-cli.json', JSON.stringify({ sandbox: { bwrapPath: shim } }));
    expect(verify()).toBe(stubDir());
    expect(removed).toEqual([dropIn]);
    expect(lines.join('\n')).toContain(`OK: removed ${dropIn}`);
  });

  test('stops with the rm command when removing its own drop-in fails', () => {
    installStub();
    removeSucceeds = false;
    const dropIn = writeDropIn('safe-agent-cli.json', JSON.stringify({ sandbox: { bwrapPath: '/other/src/bin/bwrap' } }));
    expect(verify()).toBe(1);
    expect(removed).toEqual([dropIn]);
    expect(lines.join('\n')).toContain(`sudo rm '${dropIn}'`);
    expect(commands).toEqual([`sudo rm '${dropIn}'`]);
  });

  test('without a terminal, leaves its own drop-in and prints the rm command', () => {
    installStub();
    isInteractive = false;
    const dropIn = writeDropIn('safe-agent-cli.json', JSON.stringify({ sandbox: { bwrapPath: shim } }));
    expect(verify()).toBe(1);
    expect(removed).toEqual([]);
    const out = lines.join('\n');
    expect(out).not.toContain('INFO:');
    expect(out).toContain(`sudo rm '${dropIn}'`);
  });

  test('leaves a drop-in alone that holds more than bwrapPath, or has another name', () => {
    installStub();
    const busy = writeDropIn('safe-agent-cli.json', JSON.stringify({ sandbox: { bwrapPath: shim, enabled: true } }));
    writeDropIn('admin.json', JSON.stringify({ sandbox: { bwrapPath: shim } }));
    expect(verify()).toBe(1);
    expect(removed).toEqual([]);
    const out = lines.join('\n');
    expect(out).toContain(`${busy} sets sandbox.bwrapPath`);
    expect(out).toContain('Remove sandbox.bwrapPath from the other managed settings');
    expect(out).not.toContain('sudo rm');
  });

  test('stops when a managed settings document cannot be read', () => {
    installStub();
    writeManaged('{ not json');
    expect(verify()).toBe(1);
    expect(lines.join('\n')).toContain('managed settings unreadable');
  });

  test('passes when managed settings exist without sandbox.bwrapPath', () => {
    installStub();
    writeManaged(JSON.stringify({ sandbox: { enabled: true } }));
    expect(verify()).toBe(stubDir());
  });

  test('lists the main managed file first, then the .json drop-ins in name order', () => {
    mkdirSync(join(managedDir, 'managed-settings.d'), { recursive: true });
    writeFileSync(join(managedDir, 'managed-settings.d', 'b.json'), '{}');
    writeFileSync(join(managedDir, 'managed-settings.d', 'a.json'), '{}');
    writeFileSync(join(managedDir, 'managed-settings.d', 'notes.txt'), '');
    writeManaged('{}');
    expect(managedSettingsFiles(managedDir)).toEqual([
      join(managedDir, 'managed-settings.json'),
      join(managedDir, 'managed-settings.d', 'a.json'),
      join(managedDir, 'managed-settings.d', 'b.json'),
    ]);
    expect(managedSettingsFiles(join(tmp, 'missing'))).toEqual([]);
  });

  test('reads bwrapPath from the documents it can parse and reports the others', () => {
    writeManaged('{ not json');
    mkdirSync(join(managedDir, 'managed-settings.d'), { recursive: true });
    writeFileSync(join(managedDir, 'managed-settings.d', 'a.json'), JSON.stringify({ sandbox: { bwrapPath: '/x' } }));
    const unreadable: string[] = [];
    const found = readManagedBwrapPaths(managedSettingsFiles(managedDir), (file) => unreadable.push(file));
    expect(found).toEqual([{ file: join(managedDir, 'managed-settings.d', 'a.json'), bwrapPath: '/x' }]);
    expect(unreadable).toEqual([join(managedDir, 'managed-settings.json')]);
  });
});
