import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveClaudeSessions } from '../src/claude-sessions.js';

test('returns running sessions by name and skips ended or unreadable ones', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'claude-sessions-')));
  try {
    expect(liveClaudeSessions(home)).toEqual([]);

    const dir = join(home, '.claude/sessions');
    mkdirSync(dir, { recursive: true });
    const entry = (file: string, content: string) => writeFileSync(join(dir, file), content);
    entry('1.json', JSON.stringify({ pid: process.pid, cwd: home, name: 'Fix it' }));
    entry('2.json', JSON.stringify({ pid: process.pid, cwd: '/elsewhere' }));
    entry('3.json', JSON.stringify({ pid: 2 ** 30, cwd: home, name: 'ended' }));
    entry('4.json', '{');
    entry('5.json', 'null');
    entry('6.json', JSON.stringify({ pid: process.pid }));
    // Only Linux can tell a reused pid apart.
    if (process.platform === 'linux') entry('7.json', JSON.stringify({ pid: process.pid, procStart: '1', cwd: home, name: 'reused' }));

    expect(liveClaudeSessions(home)).toEqual([
      { label: '"Fix it"', cwd: home },
      { label: `pid ${process.pid}`, cwd: '/elsewhere' },
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
