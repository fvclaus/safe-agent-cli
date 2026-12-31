import chalk from 'chalk';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { LaunchEvent, LaunchLogLevel, Sink } from './events.js';

/** Every line's leading label. */
export const LEVEL_LABELS: Readonly<Record<LaunchLogLevel, string>> = {
  ok: 'OK:',
  info: 'INFO:',
  warning: 'WARNING:',
  error: 'ERROR:',
  skip: 'SKIP:',
};

// The terminal's label colors. The mod colors its labels to match (labelStyle in
// ../launch-log-plugin/hooks/launch-log.js).
const LABEL_COLORS: Readonly<Record<LaunchLogLevel, (text: string) => string>> = {
  ok: chalk.bold.green,
  info: chalk.bold.blueBright,
  warning: chalk.bold.yellow,
  error: chalk.bold.red,
  skip: chalk.bold.gray,
};

/** The non-blank lines of `msg`, trimmed at the end. */
export function messageLines(msg: string): string[] {
  return msg
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => stripVTControlCharacters(line).trim() !== '');
}

/** What an event reads like as text: its lines, each to be led by the level's label and `tag`. */
export interface PlainEntry {
  level: LaunchLogLevel;
  /** `[stage/step] `, or nothing outside a stage. */
  tag: string;
  lines: string[];
}

const tagOf = (path: readonly string[]) => (path.length > 0 ? `[${path.join('/')}] ` : '');
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/** The event as text, or undefined for one that has none (`output` is not labeled and handled by the sinks). */
export function plainEntry(event: LaunchEvent): PlainEntry | undefined {
  switch (event.type) {
    case 'line':
      return { level: event.level, tag: tagOf(event.path), lines: messageLines(event.text) };
    case 'stage-end':
      return event.silent ? undefined : { level: 'info', tag: tagOf([event.stage]), lines: [`${event.outcome} in ${seconds(event.ms)}`] };
    case 'step-end':
      return { level: 'info', tag: tagOf(event.path), lines: [`${event.outcome} in ${seconds(event.ms)}`] };
    default:
      return undefined;
  }
}

export function coloredLines({ level, tag, lines }: PlainEntry): string[] {
  return lines.map((line) => `${LABEL_COLORS[level](LEVEL_LABELS[level])} ${tag}${line}`);
}

export function uncoloredLines({ level, tag, lines }: PlainEntry): string[] {
  return lines.map((line) => `${LEVEL_LABELS[level]} ${tag}${stripVTControlCharacters(line)}`);
}

/** The lines `log` writes for `msg` outside a stage, labeled and without colors. */
export function plainLines(level: LaunchLogLevel, msg: string): string[] {
  return uncoloredLines({ level, tag: '', lines: messageLines(msg) });
}

/** The plain display: every event as labeled lines on stderr, a subprocess's output as it came. */
export function plainSink(): Sink {
  return {
    handle(event) {
      const entry = plainEntry(event);
      const lines = entry ? coloredLines(entry) : event.type === 'output' ? [event.text] : [];
      for (const line of lines) process.stderr.write(`${line}\n`);
    },
  };
}

/** The same lines without colors, in a file that starts afresh. */
export function fileSink(path: string): Sink {
  mkdirSync(dirname(path), { recursive: true });
  let fd: number | undefined = openSync(path, 'w');
  return {
    handle(event) {
      if (fd === undefined) return;
      const entry = plainEntry(event);
      const lines = entry ? uncoloredLines(entry) : event.type === 'output' ? [stripVTControlCharacters(event.text)] : [];
      for (const line of lines) writeSync(fd, `${line}\n`);
    },
    close() {
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
    },
  };
}
