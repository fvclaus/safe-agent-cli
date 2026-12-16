import chalk from 'chalk';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

// Every status line the launcher prints before Claude Code starts goes through
// `log`, which starts each line with its level's label. It writes to stderr
// (so a failed launch is readable in the terminal) and keeps a copy that the launch-log mod (./launch-log-plugin)
// shows inside the session. Claude Code's fullscreen renderer uses the
// alternate screen, which hides everything printed before it started.

/** Env var carrying the log file's path to the mod on the bwrap path. */
export const LAUNCH_LOG_ENV = 'SAFE_AGENT_CLI_LAUNCH_LOG';

/** The mod's plugin directory, shipped in this repo. */
export const LAUNCH_LOG_PLUGIN_DIR = fileURLToPath(new URL('./launch-log-plugin', import.meta.url));

/** The mod's plugin name, as in its plugin.json. */
export const LAUNCH_LOG_PLUGIN_NAME = 'safe-agent-cli-launch-log';

export type LaunchLogLevel = 'ok' | 'info' | 'warning' | 'error' | 'skip';

export interface LaunchLogEntry {
  level: LaunchLogLevel;
  text: string;
}

/** The file the mod reads; the mod rewrites it with `consumed: true` once shown. */
export interface LaunchLogFile {
  version: 1;
  consumed: boolean;
  entries: LaunchLogEntry[];
}

/** Every line's leading label. */
export const LEVEL_LABELS: Readonly<Record<LaunchLogLevel, string>> = {
  ok: 'OK:',
  info: 'INFO:',
  warning: 'WARNING:',
  error: 'ERROR:',
  skip: 'SKIP:',
};

// The terminal's label colors. The mod colors its labels to match (labelStyle in
// ./launch-log-plugin/hooks/launch-log.js).
const LABEL_COLORS: Readonly<Record<LaunchLogLevel, (text: string) => string>> = {
  ok: chalk.bold.green,
  info: chalk.bold.blueBright,
  warning: chalk.bold.yellow,
  error: chalk.bold.red,
  skip: chalk.bold.gray,
};

/** Writes one status line, or several: every line of `msg` gets the level's label, blank lines are dropped. */
export type Log = (level: LaunchLogLevel, msg: string) => void;

/** The non-blank lines of `msg`, trimmed at the end. */
function messageLines(msg: string): string[] {
  return msg
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => stripVTControlCharacters(line).trim() !== '');
}

/** The lines `log` writes for `msg`, labeled and without colors: the text of its launch-log entries. */
export function plainLines(level: LaunchLogLevel, msg: string): string[] {
  return messageLines(msg).map((line) => `${LEVEL_LABELS[level]} ${stripVTControlCharacters(line)}`);
}

const entries: LaunchLogEntry[] = [];

export const log: Log = (level, msg) => {
  for (const line of messageLines(msg)) {
    process.stderr.write(`${LABEL_COLORS[level](LEVEL_LABELS[level])} ${line}\n`);
  }
  entries.push(...plainLines(level, msg).map((text) => ({ level, text })));
};

export function launchLogEntries(): readonly LaunchLogEntry[] {
  return entries;
}

export function resetLaunchLog(): void {
  entries.length = 0;
}

export function serializeLaunchLog(source: readonly LaunchLogEntry[] = entries): string {
  const file: LaunchLogFile = { version: 1, consumed: false, entries: [...source] };
  return JSON.stringify(file) + '\n';
}

/** Writes the log collected so far to `path`, creating its directory. */
export function writeLaunchLogFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, serializeLaunchLog(), 'utf8');
}
