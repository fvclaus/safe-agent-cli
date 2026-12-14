import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isElfBinary, resolveRealBwrap } from '../src/real-bwrap.js';

describe('resolveRealBwrap', () => {
  let dir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'real-bwrap-'));
    savedPath = process.env['PATH'];
  });
  afterEach(() => {
    process.env['PATH'] = savedPath;
    rmSync(dir, { recursive: true, force: true });
  });

  function addBwrap(folder: string, make: (path: string) => void): string {
    mkdirSync(join(dir, folder));
    const path = join(dir, folder, 'bwrap');
    make(path);
    chmodSync(path, 0o755);
    return path;
  }
  const script = (path: string) => writeFileSync(path, '#!/usr/bin/env bun\n');
  const elf = (path: string) => copyFileSync('/usr/bin/true', path);

  test('a script is not an ELF binary; /usr/bin/true is', () => {
    const s = addBwrap('s', script);
    expect(isElfBinary(s)).toBe(false);
    expect(isElfBinary('/usr/bin/true')).toBe(true);
    expect(isElfBinary(join(dir, 'missing'))).toBe(false);
  });

  test('skips every script shim ahead of the real bwrap on PATH', () => {
    const shimA = addBwrap('a', script);
    const shimB = addBwrap('b', script);
    const real = addBwrap('real', elf);
    process.env['PATH'] = [shimA, shimB, real].map((p) => join(p, '..')).join(':') + ':/usr/bin:/bin';
    expect(resolveRealBwrap()).toBe(real);
  });
});
