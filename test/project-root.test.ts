import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sbxProjectRoot } from '../src/sbx/project-root.js';

function withDir(run: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'project-root-test-')));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('sbxProjectRoot', () => {
  test('the nearest folder above the cwd with a .git directory', () => withDir((dir) => {
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
    mkdirSync(join(dir, 'repo', 'src', 'deep'), { recursive: true });
    expect(sbxProjectRoot(join(dir, 'repo', 'src', 'deep'))).toBe(join(dir, 'repo'));
  }));

  test('a .git file (linked worktree) counts too, and the nearest one wins', () => withDir((dir) => {
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
    mkdirSync(join(dir, 'repo', 'worktrees', 'wt', 'src'), { recursive: true });
    writeFileSync(join(dir, 'repo', 'worktrees', 'wt', '.git'), 'gitdir: ../../.git/worktrees/wt\n');
    expect(sbxProjectRoot(join(dir, 'repo', 'worktrees', 'wt', 'src'))).toBe(join(dir, 'repo', 'worktrees', 'wt'));
  }));

  test('the cwd itself outside a git repository', () => withDir((dir) => {
    mkdirSync(join(dir, 'plain', 'sub'), { recursive: true });
    const cwd = join(dir, 'plain', 'sub');
    // tmpdir() may itself lie inside a git checkout on some machines; only assert when it does not.
    if (sbxProjectRoot(dir) === dir) expect(sbxProjectRoot(cwd)).toBe(cwd);
  }));
});
