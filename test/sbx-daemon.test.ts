import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureSbxDaemon } from '../src/sbx/lifecycle/daemon.js';

describe('ensureSbxDaemon', () => {
  let dir: string;
  const path = process.env['PATH'];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sbx-daemon-test-'));
    mkdirSync(join(dir, 'bin'));
    process.env['PATH'] = `${join(dir, 'bin')}:${path}`;
  });
  afterEach(() => {
    process.env['PATH'] = path;
    rmSync(dir, { recursive: true, force: true });
  });

  function stubSbx(script: string): void {
    writeFileSync(join(dir, 'bin', 'sbx'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }

  test('starts the daemon without proxy variables and with the rest of the environment', async () => {
    stubSbx(`echo "$*" > '${dir}/args'; env > '${dir}/env'`);
    await ensureSbxDaemon({
      ...process.env,
      HTTPS_PROXY: 'http://127.0.0.1:1',
      https_proxy: 'http://127.0.0.1:1',
      HTTP_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: 'internal.example',
      KEPT: 'yes',
    });
    expect(readFileSync(join(dir, 'args'), 'utf8').trim()).toBe('daemon start --detach');
    const env = readFileSync(join(dir, 'env'), 'utf8');
    expect(env).not.toMatch(/^(https?|all)_proxy=/im);
    expect(env).toMatch(/^NO_PROXY=internal\.example$/m);
    expect(env).toMatch(/^KEPT=yes$/m);
  });

  test('does not wait for a daemon that keeps the output open', async () => {
    stubSbx('sleep 3 &');
    const start = performance.now();
    await ensureSbxDaemon();
    expect(performance.now() - start).toBeLessThan(2000);
  });

  test("throws with sbx's message when the daemon does not start", async () => {
    stubSbx('echo "socket in use" >&2; exit 1');
    await expect(ensureSbxDaemon()).rejects.toThrow('sbx daemon start failed: socket in use');
  });

  test('names a missing sbx', async () => {
    process.env['PATH'] = join(dir, 'bin');
    await expect(ensureSbxDaemon()).rejects.toThrow('sbx is not installed');
  });
});
