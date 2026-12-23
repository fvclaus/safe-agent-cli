import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import {
  ErrorWithFixCommands,
  fixCommandsLogged,
  launchLogEntries,
  log,
  logFatal,
  offerToCopyFixCommands,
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

describe('fix commands', () => {
  afterEach(() => resetLaunchLog());

  function quietly(body: () => void): string[] {
    const write = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      body();
      return write.mock.calls.map((call) => stripVTControlCharacters(String(call[0])));
    } finally {
      write.mockRestore();
    }
  }

  test('keeps the commands logged as an ERROR:, trimmed, and nothing else', () => {
    const out = quietly(() => {
      log('error', 'Fix with:');
      log('error', '  git remote set-head origin --auto', { command: true });
      log('info', '  gcloud projects add-iam-policy-binding p', { command: true });
    });
    expect(out).toEqual([
      'ERROR: Fix with:\n',
      'ERROR:   git remote set-head origin --auto\n',
      'INFO:   gcloud projects add-iam-policy-binding p\n',
    ]);
    expect(fixCommandsLogged()).toEqual(['git remote set-head origin --auto']);
  });

  test('asks, then copies them one per line and says so', () => {
    const copied: string[] = [];
    const out = quietly(() => {
      log('error', 'sudo chmod 0755 /a', { command: true });
      log('error', 'sudo rm /b', { command: true });
      offerToCopyFixCommands(() => true, (text) => {
        copied.push(text);
        return { ok: true, tool: 'xclip' };
      });
    });
    expect(copied).toEqual(['sudo chmod 0755 /a\nsudo rm /b']);
    expect(out.at(-1)).toBe('INFO: copied the 2 commands above to the clipboard (xclip): paste them into a terminal\n');
  });

  test('says why it could not copy', () => {
    const out = quietly(() => {
      log('error', 'rtk init -g', { command: true });
      offerToCopyFixCommands(() => true, () => ({ ok: false, reason: 'xclip exited with 1' }));
    });
    expect(out.at(-1)).toBe('WARNING: could not copy the command above to the clipboard: xclip exited with 1\n');
  });

  test('asks nothing and copies nothing without commands', () => {
    let called = false;
    quietly(() => offerToCopyFixCommands(() => {
      called = true;
      return true;
    }, () => {
      called = true;
      return { ok: true, tool: 'xclip' };
    }));
    expect(called).toBe(false);
  });

  test('copies nothing when declined', () => {
    const questions: string[] = [];
    let copied = false;
    const out = quietly(() => {
      log('error', 'rtk init -g', { command: true });
      offerToCopyFixCommands((question) => {
        questions.push(question);
        return false;
      }, () => {
        copied = true;
        return { ok: true, tool: 'xclip' };
      });
    });
    expect(questions).toEqual(['Copy the command above to the clipboard?']);
    expect(copied).toBe(false);
    expect(out).toEqual(['ERROR: rtk init -g\n']);
  });

  test('logFatal logs an error and the commands it carries', () => {
    const out = quietly(() => {
      logFatal(new ErrorWithFixCommands('not initialized; run once:', ['sbx policy init balanced']));
      logFatal('plain');
    });
    expect(out).toEqual(['ERROR: not initialized; run once:\n', 'ERROR:   sbx policy init balanced\n', 'ERROR: plain\n']);
    expect(fixCommandsLogged()).toEqual(['sbx policy init balanced']);
  });
});
