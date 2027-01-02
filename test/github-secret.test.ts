import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorWithFixCommands } from '../src/launch-log.js';
import { verifyGithubToken } from '../src/sbx/github-secret.js';

/** Runs the check against an `sbx` whose `exec` runs the shell snippet `exec` and whose `secret ls --sandbox` prints `scoped`. */
async function check(exec: string, scoped = 'No secrets found'): Promise<{ lines: string[]; error: unknown }> {
  const dir = mkdtempSync(join(tmpdir(), 'github-secret-test-'));
  const path = process.env['PATH'];
  const lines: string[] = [];
  try {
    writeFileSync(join(dir, 'sbx'), `#!/bin/sh\ncase "$1" in\n  exec) ${exec} ;;\n  secret) echo "${scoped}" ;;\nesac\n`);
    chmodSync(join(dir, 'sbx'), 0o755);
    process.env['PATH'] = `${dir}:${path}`;
    const error = await verifyGithubToken('sb', (level, msg) => lines.push(`${level} ${msg}`)).then(() => undefined, (e: unknown) => e);
    return { lines, error };
  } finally {
    process.env['PATH'] = path;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('verifyGithubToken', () => {
  test('passes when GitHub answers 200', async () => {
    const { lines, error } = await check('printf 200');
    expect(error).toBeUndefined();
    expect(lines).toEqual(['ok github: reachable from the sandbox, token not rejected']);
  });

  test('stops on a rejected token, with the command that replaces it', async () => {
    const { error } = await check('printf 401');
    expect(error).toBeInstanceOf(ErrorWithFixCommands);
    expect((error as ErrorWithFixCommands).commands).toEqual(['sbx secret set github']);
  });

  test("names the sandbox's own secret when it has one", async () => {
    const { error } = await check('printf 401', 'sb  github  ***');
    expect((error as ErrorWithFixCommands).commands).toEqual(['sbx secret set github --sandbox sb']);
  });

  test('only warns when the answer says nothing about the token', async () => {
    const outage = await check('printf 503');
    expect(outage).toEqual({ error: undefined, lines: ['warning could not check the GitHub token from inside the sandbox: HTTP status 503'] });
    const offline = await check('printf 000; echo "curl: (6) Could not resolve host" >&2; exit 6');
    expect(offline.error).toBeUndefined();
    expect(offline.lines).toEqual(['warning could not check the GitHub token from inside the sandbox: curl: (6) Could not resolve host']);
  });
});
