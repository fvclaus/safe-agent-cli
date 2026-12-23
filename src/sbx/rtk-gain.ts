import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Log } from '../launch-log.js';
import { stateDir } from '../state-files.js';
import { runCommand } from './lifecycle/sbx-cli.js';

// `rtk gain` on the host, sandboxes included. rtk records every command in a
// SQLite database, history.db, and the rtk of a sandbox (see rtk-sbx.ts) has
// one of its own there. Its rows are added to the host's: right after Claude
// exits, and at the next launch for a session whose launcher died first.
//
// The host's database is not mounted into the sandbox: SQLite's WAL mode needs
// memory shared by all its users, which the host and a microVM don't have.
//
// A sandbox is never started for this. sbx stops it shortly after its last
// session, and any `sbx exec` would start it again, so the collection after a
// session asks for its state first; at a launch it runs anyway.
//
// It is a statistic: whatever goes wrong is a warning, within a time limit.

/**
 * The tables with one row per event, whose rows are recognized when they are collected again. engine_attribution
 * holds running totals, which would be counted twice, and classifier_cache is a cache.
 */
const EVENT_TABLES = ['commands', 'parse_failures', 'hook_decisions', 'recall_events'] as const;

const TIME_LIMIT_MS = 10_000;

export interface RtkRows {
  /** rtk's schema version (`PRAGMA user_version`). */
  version: number;
  tables: Record<string, Record<string, unknown>[]>;
}

/** Runs in the sandbox's Node: prints the rows as RtkRows, read in one transaction, or nothing without a database. */
const EXPORT_SCRIPT = `
const { existsSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const env = process.env;
const path = env.RTK_DB_PATH || join(env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'rtk/history.db');
if (existsSync(path)) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 3000; BEGIN');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
  const tables = {};
  for (const table of ${JSON.stringify(EVENT_TABLES)}) {
    if (present.has(table)) tables[table] = db.prepare('SELECT * FROM ' + table).all();
  }
  db.exec('COMMIT');
  db.close();
  process.stdout.write(JSON.stringify({ version, tables }));
}
`;

/** The host's history.db, found the way rtk does: RTK_DB_PATH, then config.toml, then the platform's data folder. */
export function hostHistoryDb(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (env['RTK_DB_PATH']) return env['RTK_DB_PATH'];
  const macDir = join(home, 'Library', 'Application Support');
  const configDir = platform === 'darwin' ? macDir : env['XDG_CONFIG_HOME'] || join(home, '.config');
  const config = join(configDir, 'rtk', 'config.toml');
  if (existsSync(config)) {
    const parsed = Bun.TOML.parse(readFileSync(config, 'utf8')) as { tracking?: { database_path?: unknown } };
    const path = parsed.tracking?.database_path;
    if (typeof path === 'string' && path !== '') return path;
  }
  const dataDir = platform === 'darwin' ? macDir : env['XDG_DATA_HOME'] || join(home, '.local', 'share');
  return join(dataDir, 'rtk', 'history.db');
}

/** Copies the open database to `path`, readable by its owner only, unless a copy is there already. */
function backUpOnce(db: Database, path: string): void {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.${process.pid}`;
  try {
    db.run('VACUUM INTO ?', [partial]);
    chmodSync(partial, 0o600);
    renameSync(partial, path);
  } finally {
    rmSync(partial, { force: true });
  }
}

function insertNewRows(db: Database, table: string, rows: readonly Record<string, unknown>[]): number {
  const [first] = rows;
  if (first === undefined) return 0;
  const hostColumns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  // `id` is only a row number, which the host assigns itself.
  const columns = hostColumns.filter((c) => c !== 'id' && c in first);
  if (!columns.includes('timestamp')) throw new Error(`rtk's table ${table} has no timestamp`);
  const values = columns.map((_, i) => `?${i + 1}`);
  // `=` on the indexed timestamp finds the candidates, `IS` compares the rest, NULLs included.
  const same = columns.map((c, i) => `"${c}" ${c === 'timestamp' ? '=' : 'IS'} ${values[i]}`).join(' AND ');
  const insert = db.query(
    `INSERT OR IGNORE INTO ${table} (${columns.map((c) => `"${c}"`).join(', ')}) ` +
      `SELECT ${values.join(', ')} WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE ${same})`,
  );
  let added = 0;
  for (const row of rows) {
    const bound = columns.map((c) => {
      const value = row[c] ?? null;
      if (value !== null && typeof value !== 'string' && typeof value !== 'number') {
        throw new Error(`rtk's table ${table} has an unexpected value in ${c}`);
      }
      return value;
    });
    added += insert.run(...bound).changes;
  }
  return added;
}

/**
 * Adds the sandbox's rows the host's history.db at `hostDb` lacks, all or none, and returns how many commands and
 * other events that were. Databases of different schema versions are left alone. The host's is backed up to
 * `backup` before the first merge ever.
 */
export function mergeRtkRows(
  hostDb: string,
  rows: RtkRows,
  backup: string,
): { kind: 'merged'; commands: number; others: number } | { kind: 'versions differ'; host: number } {
  const db = new Database(hostDb, { readwrite: true, create: false });
  try {
    db.run('PRAGMA busy_timeout = 3000');
    const host = db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;
    if (host !== rows.version) return { kind: 'versions differ', host };
    if (EVENT_TABLES.every((table) => (rows.tables[table] ?? []).length === 0)) return { kind: 'merged', commands: 0, others: 0 };
    backUpOnce(db, backup);
    const merge = db.transaction(() => EVENT_TABLES.map((table) => insertNewRows(db, table, rows.tables[table] ?? [])));
    const [commands = 0, ...others] = merge.immediate();
    return { kind: 'merged', commands, others: others.reduce((sum, n) => sum + n, 0) };
  } finally {
    db.close();
  }
}

function parseRows(stdout: string): RtkRows {
  const parsed = JSON.parse(stdout) as Partial<RtkRows> | null;
  if (typeof parsed?.version !== 'number' || typeof parsed.tables !== 'object' || parsed.tables === null) {
    throw new Error('the sandbox sent something else than rtk rows');
  }
  return parsed as RtkRows;
}

export interface CollectOptions {
  hostDb?: string;
  backup?: string;
  timeLimitMs?: number;
}

/**
 * Adds what the sandbox's rtk recorded to the host's `rtk gain`. `moment` is `launch` while the sandbox runs for a
 * launch, or `exit` right after Claude exited, when a sandbox that has stopped is left alone. Never throws.
 */
export async function collectRtkGain(
  sandboxName: string,
  moment: 'launch' | 'exit',
  log: Log,
  options: CollectOptions = {},
): Promise<void> {
  const deadline = performance.now() + (options.timeLimitMs ?? TIME_LIMIT_MS);
  const run = (cmd: string[]) => runCommand(cmd, { timeoutMs: Math.max(1, deadline - performance.now()) });
  try {
    const hostDb = options.hostDb ?? hostHistoryDb();
    if (!existsSync(hostDb)) {
      if (moment === 'launch') log('skip', `rtk gain: the host has no ${hostDb} to add this sandbox's commands to`);
      return;
    }

    if (moment === 'exit') {
      const inspected = await run(['sbx', 'inspect', sandboxName, '--json']);
      const state = inspected.exitCode === 0 ? (JSON.parse(inspected.stdout) as { state?: unknown }).state : undefined;
      if (state !== 'running') {
        log('skip', "rtk gain: the sandbox has stopped; this session's commands are added at the next launch");
        return;
      }
    }

    const exported = await run(['sbx', 'exec', sandboxName, 'node', '-e', EXPORT_SCRIPT]);
    if (exported.exitCode !== 0) {
      throw new Error(`reading them needs Node.js 22.13 or later in the sandbox: ${exported.stderr.trim() || `exit code ${exported.exitCode}`}`);
    }
    if (exported.stdout.trim() === '') {
      if (moment === 'launch') log('skip', 'rtk gain: rtk has recorded nothing in this sandbox yet');
      return;
    }

    const rows = parseRows(exported.stdout);
    const result = mergeRtkRows(hostDb, rows, options.backup ?? join(stateDir('sbx'), 'rtk-history-backup.db'));
    if (result.kind === 'versions differ') {
      // rtk updates a database when it next opens it, so after an update the two differ until both rtks have run.
      log(
        moment === 'launch' ? 'skip' : 'warning',
        `rtk gain: this sandbox's commands are not added yet: rtk's database has version ${rows.version} there and ` +
          `${result.host} on the host; ` +
          (result.host < rows.version ? 'run `rtk gain` on the host to update it' : 'the next rtk command there updates it'),
      );
    } else if (result.commands + result.others > 0) {
      log('ok', `rtk gain: added ${result.commands} command(s) and ${result.others} other event(s) from this sandbox`);
    } else if (moment === 'launch') {
      log('skip', "rtk gain: the host already has all of this sandbox's commands");
    }
  } catch (e) {
    log('warning', `rtk gain: this sandbox's commands could not be added: ${e instanceof Error ? e.message : String(e)}`);
  }
}
