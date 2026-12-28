import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyIntoSandbox } from '../src/sbx/lifecycle/sbx-cli.js';
import { withLocalSbx } from './local-sbx.js';

describe('copyIntoSandbox', () => {
  /** A `sudo` on PATH that records its arguments. */
  function recordSudo(dir: string): () => string | undefined {
    const log = join(dir, 'sudo-args');
    writeFileSync(join(dir, 'bin/sudo'), `#!/bin/sh\necho "$*" > '${log}'\n`);
    chmodSync(join(dir, 'bin/sudo'), 0o755);
    return () => (existsSync(log) ? readFileSync(log, 'utf8').trim() : undefined);
  }

  test('needs no sudo for a copy that already belongs to the sandbox user', async () => {
    await withLocalSbx(async ({ dir, home }) => {
      const sudoArgs = recordSudo(dir);
      writeFileSync(join(dir, 'env'), 'x', { mode: 0o600 });
      await copyIntoSandbox('sb', join(dir, 'env'), join(home, 'env'));
      expect(readFileSync(join(home, 'env'), 'utf8')).toBe('x');
      expect(sudoArgs()).toBeUndefined();
    });
  });

  test("hands a copy with another user's uid to the sandbox user", async () => {
    await withLocalSbx(async ({ dir }) => {
      const sudoArgs = recordSudo(dir);
      // Stands in for a copy with the host's uid: /dev/null belongs to root, and cp does nothing.
      writeFileSync(join(dir, 'env'), 'x');
      writeFileSync(join(dir, 'bin/cp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await copyIntoSandbox('sb', join(dir, 'env'), '/dev/null');
      expect(sudoArgs()).toBe(`chown ${process.getuid!()}:${process.getgid!()} /dev/null`);
    });
  });

  test('throws when the copy fails', async () => {
    await withLocalSbx(async ({ dir, home }) => {
      await expect(copyIntoSandbox('sb', join(dir, 'missing'), join(home, 'x'))).rejects.toThrow('copying');
    });
  });
});
