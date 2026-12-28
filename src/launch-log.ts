import chalk from 'chalk';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { type ClipboardResult, copyToClipboard } from './clipboard.js';

// Every status line the launcher prints before Claude Code starts goes through
// `log`, which starts each line with its level's label. It writes to stderr
// (so a failed launch is readable in the terminal) and keeps a copy that the launch-log mod (./launch-log-plugin)
// shows inside the session. Claude Code's fullscreen renderer uses the
// alternate screen, which hides everything printed before it started.

/** Env var carrying the log file's path to the mod on the bwrap path. */
export const LAUNCH_LOG_ENV = 'SAFE_AGENT_CLI_LAUNCH_LOG';

/** The mod's plugin directory, shipped in this repo. */
export const LAUNCH_LOG_PLUGIN_DIR = fileURLToPath(new URL('./launch-log-plugin', import.meta.url));

/** The mod's files, relative to LAUNCH_LOG_PLUGIN_DIR: what a sandbox needs of it. */
export const LAUNCH_LOG_PLUGIN_FILES = [
  '.claude-plugin/plugin.json',
  'hooks/hooks.json',
  'hooks/register.js',
  'hooks/launch-log.js',
] as const;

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

export interface LogOptions {
  /**
   * Every line of `msg` is a shell command for the user to run. For commands logged as an `ERROR:`, a process
   * exiting with a nonzero code (an aborted launch, which they fix) asks in the terminal whether to copy them to
   * the clipboard.
   */
  command?: boolean;
}

/** Writes one status line, or several: every line of `msg` gets the level's label, blank lines are dropped. */
export type Log = (level: LaunchLogLevel, msg: string, options?: LogOptions) => void;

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
const fixCommands: string[] = [];
let copyOnExitArmed = false;

export const log: Log = (level, msg, options = {}) => {
  for (const line of messageLines(msg)) {
    process.stderr.write(`${LABEL_COLORS[level](LEVEL_LABELS[level])} ${line}\n`);
  }
  entries.push(...plainLines(level, msg).map((text) => ({ level, text })));
  if (options.command && level === 'error') {
    fixCommands.push(...messageLines(msg).map((line) => stripVTControlCharacters(line).trim()));
    if (!copyOnExitArmed) {
      copyOnExitArmed = true;
      process.once('exit', (code) => {
        if (code !== 0) offerToCopyFixCommands();
      });
    }
  }
};

/** The commands logged as an `ERROR:` with `command: true`, in order. */
export function fixCommandsLogged(): readonly string[] {
  return fixCommands;
}

// Bun's global confirm(): prints `message [y/N] ` and reads a line from stdin. Declared here because this project
// typechecks against Node's types.
declare const confirm: (message: string) => boolean;

/**
 * Asks the yes/no `question` in the terminal (`[y/N]`, answered with Enter); false without a terminal, where
 * nothing is asked. Synchronous (Bun's `confirm`), since it runs in the process's `exit` handler.
 */
function askInTerminal(question: string): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY) && confirm(question);
}

/**
 * Asks whether to copy every command logged as an `ERROR:` with `command: true` to the clipboard; on yes copies
 * them, one per line, and says so, or why not.
 */
export function offerToCopyFixCommands(
  ask: (question: string) => boolean = askInTerminal,
  copy: (text: string) => ClipboardResult = copyToClipboard,
): void {
  if (fixCommands.length === 0) return;
  const what = fixCommands.length === 1 ? 'the command above' : `the ${fixCommands.length} commands above`;
  if (!ask(`Copy ${what} to the clipboard?`)) return;
  const result = copy(fixCommands.join('\n'));
  if (result.ok) {
    log('info', `copied ${what} to the clipboard (${result.tool}): paste ${fixCommands.length === 1 ? 'it' : 'them'} into a terminal`);
  } else {
    log('warning', `could not copy ${what} to the clipboard: ${result.reason}`);
  }
}

/** An error whose fix is to run `commands`; `logFatal` logs them as commands. */
export class ErrorWithFixCommands extends Error {
  constructor(message: string, readonly commands: readonly string[]) {
    super(message);
  }
}

/** Logs what made an entrypoint fail, as an `ERROR:`, followed by the commands that fix it if it carries any. */
export function logFatal(e: unknown): void {
  log('error', e instanceof Error ? e.message : String(e));
  if (e instanceof ErrorWithFixCommands) {
    for (const command of e.commands) log('error', `  ${command}`, { command: true });
  }
}

export function launchLogEntries(): readonly LaunchLogEntry[] {
  return entries;
}

export function resetLaunchLog(): void {
  entries.length = 0;
  fixCommands.length = 0;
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
