import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectRtkGain, hostHistoryDb, mergeRtkRows, type RtkRows } from '../src/sbx/rtk-gain.js';

/** A history.db with rtk 1.4.0's event tables (schema version 5). */
function createHistory(path: string, version = 5): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.run('PRAGMA journal_mode = WAL');
  db.run(`CREATE TABLE commands (id INTEGER PRIMARY KEY, timestamp TEXT NOT NULL, original_cmd TEXT NOT NULL,
    rtk_cmd TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, saved_tokens INTEGER NOT NULL,
    savings_pct REAL NOT NULL, exec_time_ms INTEGER DEFAULT 0, project_path TEXT DEFAULT '', invocation_id TEXT)`);
  db.run('CREATE INDEX idx_timestamp ON commands(timestamp)');
  db.run(`CREATE TABLE parse_failures (id INTEGER PRIMARY KEY, timestamp TEXT NOT NULL, raw_command TEXT NOT NULL,
    error_message TEXT NOT NULL, fallback_succeeded INTEGER NOT NULL DEFAULT 0, project_path TEXT DEFAULT '')`);
  db.run(`CREATE TABLE recall_events (event_id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, project_path TEXT NOT NULL
    DEFAULT '', emitted_bytes INTEGER NOT NULL, output_tokens INTEGER NOT NULL)`);
  db.run('CREATE TABLE engine_attribution (day TEXT, calls INTEGER)');
  db.run(`PRAGMA user_version = ${version}`);
  return db;
}

function addCommand(db: Database, timestamp: string, cmd = 'git status', savings = 87.3): void {
  db.run(
    'INSERT INTO commands (timestamp, original_cmd, rtk_cmd, input_tokens, output_tokens, saved_tokens, savings_pct) VALUES (?, ?, ?, 10, 2, 8, ?)',
    [timestamp, cmd, `rtk ${cmd}`, savings],
  );
}

const count = (path: string, table = 'commands') => {
  const db = new Database(path, { readonly: true });
  const n = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
  db.close();
  return n;
};

interface Fake {
  dir: string;
  hostDb: string;
  boxDb: string;
  backup: string;
  collect: (moment: 'launch' | 'exit', timeLimitMs?: number) => Promise<string[]>;
  /** The sbx subcommands run so far. */
  calls: () => Promise<string[]>;
  setState: (state: string) => void;
}

/** An `sbx` on PATH whose sandbox runs `node` as this Bun, with a history.db of its own at `boxDb`. */
async function withSandbox(body: (fake: Fake) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'rtk-gain-test-'));
  const path = process.env['PATH'];
  try {
    const hostDb = join(dir, 'host/history.db');
    const boxDb = join(dir, 'box/rtk/history.db');
    const backup = join(dir, 'state/backup.db');
    const setState = (state: string) => writeFileSync(join(dir, 'state.json'), JSON.stringify({ state }));
    setState('running');
    writeFileSync(
      join(dir, 'sbx'),
      `#!/bin/sh
echo "$1" >> '${dir}/calls'
case "$1" in
  inspect) cat '${dir}/state.json' ;;
  exec) [ -e '${dir}/hang' ] && exec sleep 30
        shift 3; XDG_DATA_HOME='${dir}/box' RTK_DB_PATH= exec '${process.execPath}' "$@" ;;
esac
`,
    );
    chmodSync(join(dir, 'sbx'), 0o755);
    process.env['PATH'] = `${dir}:${path}`;
    const collect = async (moment: 'launch' | 'exit', timeLimitMs?: number) => {
      const lines: string[] = [];
      await collectRtkGain('sb', moment, (level, msg) => lines.push(`${level} ${msg}`), {
        hostDb, backup, ...(timeLimitMs !== undefined && { timeLimitMs }),
      });
      return lines;
    };
    const calls = async () => (existsSync(join(dir, 'calls')) ? (await Bun.file(join(dir, 'calls')).text()).trimEnd().split('\n') : []);
    await body({ dir, hostDb, boxDb, backup, collect, calls, setState });
  } finally {
    process.env['PATH'] = path;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('collectRtkGain', () => {
  test("adds the sandbox's rows once, next to the host's, and backs the host's database up first", async () => {
    await withSandbox(async ({ hostDb, boxDb, backup, collect }) => {
      const host = createHistory(hostDb);
      addCommand(host, '2026-12-01T10:00:00.1+00:00');
      host.close();
      const box = createHistory(boxDb);
      addCommand(box, '2026-12-02T10:00:00.1+00:00');
      addCommand(box, '2026-12-02T10:00:00.2+00:00', "grep 'ü' \"x\"", 100);
      box.run("INSERT INTO parse_failures (timestamp, raw_command, error_message) VALUES ('2026-12-02T10:00:01+00:00', 'x', 'y')");
      box.run("INSERT INTO recall_events VALUES ('e1', '2026-12-02T10:00:01+00:00', '/p', 1, 2)");
      box.run("INSERT INTO engine_attribution VALUES ('2026-12-02', 5)");

      // Uncheckpointed rows count too: the sandbox's database is still open here, as by a second session.
      expect(await collect('exit')).toEqual(['ok rtk gain: added 2 command(s) and 2 other event(s) from this sandbox']);
      expect([count(hostDb), count(hostDb, 'parse_failures'), count(hostDb, 'recall_events')]).toEqual([3, 1, 1]);
      expect(count(hostDb, 'engine_attribution')).toBe(0);
      expect(count(backup)).toBe(1);
      expect(statSync(backup).mode & 0o777).toBe(0o600);

      expect(await collect('exit')).toEqual([]);
      expect(await collect('launch')).toEqual(["skip rtk gain: the host already has all of this sandbox's commands"]);
      addCommand(box, '2026-12-03T10:00:00+00:00');
      box.close();
      expect(await collect('launch')).toEqual(['ok rtk gain: added 1 command(s) and 0 other event(s) from this sandbox']);
      expect(count(hostDb)).toBe(4);
      expect(count(backup)).toBe(1);
    });
  });

  test('leaves a stopped sandbox alone after a session', async () => {
    await withSandbox(async ({ hostDb, boxDb, collect, calls, setState }) => {
      createHistory(hostDb).close();
      createHistory(boxDb).close();
      setState('stopped');
      expect(await collect('exit')).toEqual([
        "skip rtk gain: the sandbox has stopped; this session's commands are added at the next launch",
      ]);
      expect(await calls()).toEqual(['inspect']);
    });
  });

  test('without a database on either side there is nothing to do', async () => {
    await withSandbox(async ({ hostDb, collect, calls }) => {
      expect(await collect('exit')).toEqual([]);
      expect(await calls()).toEqual([]);
      expect(existsSync(hostDb)).toBe(false);
      createHistory(hostDb).close();
      expect(await collect('exit')).toEqual([]);
      expect(await collect('launch')).toEqual(['skip rtk gain: rtk has recorded nothing in this sandbox yet']);
    });
  });

  test('does not merge different schema versions', async () => {
    await withSandbox(async ({ hostDb, boxDb, backup, collect }) => {
      createHistory(hostDb, 5).close();
      const box = createHistory(boxDb, 6);
      addCommand(box, '2026-12-02T10:00:00+00:00');
      box.close();
      const [line] = await collect('exit');
      expect(line).toStartWith('warning rtk gain:');
      expect(line).toContain('version 6 there and 5 on the host; run `rtk gain` on the host');
      expect((await collect('launch'))[0]).toStartWith('skip ');
      expect(count(hostDb)).toBe(0);
      expect(existsSync(backup)).toBe(false);
    });
  });

  test('a damaged database on either side is a warning', async () => {
    await withSandbox(async ({ hostDb, boxDb, collect }) => {
      createHistory(hostDb).close();
      mkdirSync(dirname(boxDb), { recursive: true });
      writeFileSync(boxDb, 'not a database, and long enough to be read as one'.repeat(20));
      expect((await collect('exit'))[0]).toStartWith("warning rtk gain: this sandbox's commands could not be added");

      rmSync(boxDb);
      const box = createHistory(boxDb);
      addCommand(box, '2026-12-02T10:00:00+00:00');
      box.close();
      rmSync(hostDb);
      writeFileSync(hostDb, 'not a database, and long enough to be read as one'.repeat(20));
      expect((await collect('exit'))[0]).toStartWith("warning rtk gain: this sandbox's commands could not be added");
    });
  });

  test('gives up after the time limit', async () => {
    await withSandbox(async ({ dir, hostDb, collect }) => {
      createHistory(hostDb).close();
      writeFileSync(join(dir, 'hang'), '');
      const start = performance.now();
      expect((await collect('exit', 400))[0]).toContain('took too long');
      expect(performance.now() - start).toBeLessThan(3000);
    });
  });
});

describe('mergeRtkRows', () => {
  test('adds all rows or none', async () => {
    await withSandbox(async ({ hostDb, backup }) => {
      createHistory(hostDb).close();
      const row = {
        timestamp: 't1', original_cmd: 'a', rtk_cmd: 'b', input_tokens: 1, output_tokens: 1, saved_tokens: 0, savings_pct: 0,
      };
      const rows: RtkRows = { version: 5, tables: { commands: [row, { ...row, timestamp: 't2', original_cmd: { no: 1 } }] } };
      expect(() => mergeRtkRows(hostDb, rows, backup)).toThrow('unexpected value in original_cmd');
      expect(count(hostDb)).toBe(0);
    });
  });
});

describe('hostHistoryDb', () => {
  test('follows RTK_DB_PATH, then config.toml, then the data folder', () => {
    const home = mkdtempSync(join(tmpdir(), 'rtk-gain-home-'));
    try {
      expect(hostHistoryDb({}, home, 'linux')).toBe(join(home, '.local/share/rtk/history.db'));
      expect(hostHistoryDb({ XDG_DATA_HOME: '/data' }, home, 'linux')).toBe('/data/rtk/history.db');
      expect(hostHistoryDb({}, home, 'darwin')).toBe(join(home, 'Library/Application Support/rtk/history.db'));
      mkdirSync(join(home, '.config/rtk'), { recursive: true });
      writeFileSync(join(home, '.config/rtk/config.toml'), '[tracking]\ndatabase_path = "/custom/history.db"\n');
      expect(hostHistoryDb({}, home, 'linux')).toBe('/custom/history.db');
      expect(hostHistoryDb({ RTK_DB_PATH: '/env.db' }, home, 'linux')).toBe('/env.db');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
