import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface LocalSbx {
  /** A temporary folder, removed afterwards. */
  dir: string;
  /** The "sandbox's" home folder, inside `dir`. */
  home: string;
  /** The `sbx` subcommands run since the last call. */
  takeCalls: () => string[];
}

/** Runs `body` with an `sbx` on PATH whose "sandbox" is the host: `exec` runs the command, `cp` copies the file. */
export async function withLocalSbx(body: (sbx: LocalSbx) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'local-sbx-test-'));
  const path = process.env['PATH'];
  try {
    const bin = join(dir, 'bin');
    const home = join(dir, 'home');
    const callLog = join(dir, 'calls');
    mkdirSync(bin);
    mkdirSync(home);
    writeFileSync(
      join(bin, 'sbx'),
      `#!/bin/sh
echo "$1" >> '${callLog}'
case "$1" in
  exec) shift; [ "$1" = -i ] && shift; shift; exec "$@" ;;
  cp) exec cp -p "\${2#sb:}" "\${3#sb:}" ;;
esac
exit 64
`,
    );
    chmodSync(join(bin, 'sbx'), 0o755);
    process.env['PATH'] = `${bin}:${path}`;
    const takeCalls = () => {
      const calls = existsSync(callLog) ? readFileSync(callLog, 'utf8').trimEnd().split('\n') : [];
      rmSync(callLog, { force: true });
      return calls;
    };
    await body({ dir, home, takeCalls });
  } finally {
    process.env['PATH'] = path;
    rmSync(dir, { recursive: true, force: true });
  }
}
