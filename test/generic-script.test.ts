import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { genericScriptArgs, requireGenericScript, runGenericScript } from '../src/sbx/generic-script.js';

function withScript(body: (dir: string) => string, run: (scriptPath: string, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'generic-script-test-'));
  try {
    const scriptPath = join(dir, 'script.sh');
    writeFileSync(scriptPath, `#!/usr/bin/env bash\n${body(dir)}`, { mode: 0o755 });
    run(scriptPath, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('requireGenericScript', () => {
  test('a missing flag is an error', () => {
    expect(() => requireGenericScript(undefined)).toThrow('--generic-script <path> is required');
  });

  test('a path that does not exist is an error', () => {
    expect(() => requireGenericScript('/does/not/exist/claude-generic.sh')).toThrow('does not exist');
  });
});

describe('genericScriptArgs', () => {
  test('the launch command comes first, verbatim, followed by one --copy per path', () => {
    expect(genericScriptArgs(['run', '--voice'], false, ['/home/u/.secrets/env', '/home/u/b c']))
      .toEqual(['run', '--voice', '--copy', '/home/u/.secrets/env', '--copy', '/home/u/b c']);
  });

  test('--clone comes right after the launch command, before the --copy switches', () => {
    expect(genericScriptArgs(['run'], true, ['/home/u/p/CLAUDE.local.md']))
      .toEqual(['run', '--clone', '--copy', '/home/u/p/CLAUDE.local.md']);
  });

  test('without files to copy it is the launch command alone', () => {
    expect(genericScriptArgs(['run'], false, [])).toEqual(['run']);
  });
});

describe('runGenericScript', () => {
  test('runs the script directly and passes every argument through unchanged', () =>
    withScript(
      (dir) => `printf "%s|" "$@" > ${JSON.stringify(join(dir, 'argv'))}\n`,
      (scriptPath, dir) => {
        runGenericScript(scriptPath, ['run', '--copy', '/home/u/a b']);
        expect(readFileSync(join(dir, 'argv'), 'utf8')).toBe('run|--copy|/home/u/a b|');
      },
    ));

  test('a non-zero exit is an error', () =>
    withScript(
      () => 'exit 3\n',
      (scriptPath) => {
        expect(() => runGenericScript(scriptPath, ['run'])).toThrow('exited with code 3');
      },
    ));
});
