import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import chalk from 'chalk';
import {
  launchLogEntries,
  log,
  plainLines,
  resetLaunchLog,
  serializeLaunchLog,
  writeLaunchLogFile,
} from '../src/launch-log.js';

describe('plainLines', () => {
  test('labels every line, drops blank ones and strips colors', () => {
    expect(plainLines('warning', `${chalk.bold('first')}\n\n  second\n`)).toEqual(['WARNING: first', 'WARNING:   second']);
  });

  test.each([
    ['ok', 'OK: x'],
    ['info', 'INFO: x'],
    ['warning', 'WARNING: x'],
    ['error', 'ERROR: x'],
    ['skip', 'SKIP: x'],
  ] as const)('%s -> %s', (level, line) => {
    expect(plainLines(level, 'x')).toEqual([line]);
  });
});

describe('log', () => {
  afterEach(() => resetLaunchLog());

  test('writes every line labeled to stderr and keeps a copy', () => {
    const write = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      log('warning', 'careful');
      log('info', 'one\ntwo');
      expect(write).toHaveBeenCalledTimes(3);
      expect(write.mock.calls[0]?.[0]).toBe(chalk.bold.yellow('WARNING:') + ' careful\n');
      expect(write.mock.calls[2]?.[0]).toBe(chalk.bold.blueBright('INFO:') + ' two\n');
    } finally {
      write.mockRestore();
    }
    expect(launchLogEntries()).toEqual([
      { level: 'warning', text: 'WARNING: careful' },
      { level: 'info', text: 'INFO: one' },
      { level: 'info', text: 'INFO: two' },
    ]);
  });

  test('serializes to the contract the mod reads', () => {
    const write = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      log('ok', 'done');
    } finally {
      write.mockRestore();
    }
    expect(JSON.parse(serializeLaunchLog())).toEqual({
      version: 1,
      consumed: false,
      entries: [{ level: 'ok', text: 'OK: done' }],
    });
  });

  test('writeLaunchLogFile creates the directory and writes the log', () => {
    const write = spyOn(process.stderr, 'write').mockImplementation(() => true);
    const dir = mkdtempSync(join(tmpdir(), 'launch-log-test-'));
    try {
      log('ok', 'done');
      const path = join(dir, 'nested', 'launch-log.json');
      writeLaunchLogFile(path);
      expect(JSON.parse(readFileSync(path, 'utf8')).entries).toHaveLength(1);
    } finally {
      write.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
