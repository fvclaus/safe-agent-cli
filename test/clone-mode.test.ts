import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cloneLocalFiles,
  gitTrackedPaths,
  notIgnoredPaths,
  symlinkCopyPath,
  uncommittedPaths,
} from '../src/sbx/clone-mode.js';
import { parseArgs } from '../src/commands/sbx-claude-code-generic.js';

function git(root: string, ...args: string[]): void {
  const result = spawnSync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
}

function withRepo(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'clone-mode-test-'));
  try {
    git(root, 'init', '-q');
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function write(root: string, path: string, content = 'x\n'): string {
  const full = join(root, path);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
  return full;
}

describe('parseArgs (sbx-claude-code-generic)', () => {
  test('--clone is ours; everything after -- goes to the script', () => {
    const args = parseArgs(['--generic-script', '/s.sh', '--clone', '--', 'run', '--clone']);
    expect(args.clone).toBe(true);
    expect(args.launchCommand).toEqual(['run', '--clone']);
  });

  test('without --clone, a --clone after -- stays in the launch command only', () => {
    const args = parseArgs(['--generic-script', '/s.sh', '--', 'run', '--clone']);
    expect(args.clone).toBe(false);
    expect(args.launchCommand).toEqual(['run', '--clone']);
  });
});

describe('cloneLocalFiles', () => {
  test('lists the launch folder\'s CLAUDE.local.md and .claude/settings.local.json that exist', () =>
    withRepo((root) => {
      expect(cloneLocalFiles(root)).toEqual([]);
      const settings = write(root, '.claude/settings.local.json', '{}\n');
      expect(cloneLocalFiles(root)).toEqual([settings]);
      const md = write(root, 'CLAUDE.local.md');
      expect(cloneLocalFiles(root)).toEqual([md, settings]);
    }));
});

describe('symlinkCopyPath', () => {
  const candidate = { source: '/home/u/p/.env', target: '/home/u/secrets/env' };

  test('without clone mode the target is copied', () => {
    expect(symlinkCopyPath(candidate, undefined)).toBe(candidate.target);
  });

  test('in clone mode a tracked symlink keeps its target', () => {
    expect(symlinkCopyPath(candidate, new Set([candidate.source]))).toBe(candidate.target);
  });

  test('in clone mode an untracked symlink is copied to its own path', () => {
    expect(symlinkCopyPath(candidate, new Set())).toBe(candidate.source);
  });
});

describe('gitTrackedPaths', () => {
  test('holds committed and staged files, symlinks included, as absolute paths', () =>
    withRepo((root) => {
      const committed = write(root, 'sub/a.txt');
      symlinkSync('/etc/hostname', join(root, 'tracked-link'));
      git(root, 'add', '.');
      git(root, 'commit', '-qm', 'init');
      const staged = write(root, 'b.txt');
      git(root, 'add', 'b.txt');
      symlinkSync('/etc/hostname', join(root, 'untracked-link'));
      expect([...gitTrackedPaths(root)].sort()).toEqual([staged, committed, join(root, 'tracked-link')].sort());
    }));
});

describe('uncommittedPaths', () => {
  test('a clean tree has none', () =>
    withRepo((root) => {
      write(root, 'a.txt');
      git(root, 'add', '.');
      git(root, 'commit', '-qm', 'init');
      expect(uncommittedPaths(root)).toEqual([]);
    }));

  test('lists modified, staged, deleted, renamed and untracked files, not ignored ones', () =>
    withRepo((root) => {
      write(root, '.gitignore', 'ignored.txt\n');
      write(root, 'modified.txt');
      write(root, 'deleted.txt');
      write(root, 'old-name.txt', 'rename me\n');
      git(root, 'add', '.');
      git(root, 'commit', '-qm', 'init');
      write(root, 'modified.txt', 'changed\n');
      rmSync(join(root, 'deleted.txt'));
      git(root, 'mv', 'old-name.txt', 'new name.txt');
      write(root, 'staged.txt');
      git(root, 'add', 'staged.txt');
      write(root, 'dir/untracked.txt');
      write(root, 'ignored.txt');
      expect(uncommittedPaths(root).sort()).toEqual(
        ['deleted.txt', 'dir/untracked.txt', 'modified.txt', 'new name.txt', 'staged.txt'].sort(),
      );
    }));
});

describe('notIgnoredPaths', () => {
  test('returns the paths git does not ignore, tracked ones included', () =>
    withRepo((root) => {
      write(root, '.gitignore', 'CLAUDE.local.md\n');
      const tracked = write(root, 'tracked.txt');
      git(root, 'add', '.');
      git(root, 'commit', '-qm', 'init');
      const md = write(root, 'CLAUDE.local.md');
      const settings = write(root, '.claude/settings.local.json', '{}\n');
      expect(notIgnoredPaths(root, [md, settings, tracked])).toEqual([settings, tracked]);
    }));

  test('all ignored gives none', () =>
    withRepo((root) => {
      write(root, '.gitignore', '*.local.*\n');
      const md = write(root, 'CLAUDE.local.md');
      expect(notIgnoredPaths(root, [md])).toEqual([]);
    }));

  test('no paths gives none without running git', () => {
    expect(notIgnoredPaths('/does/not/exist', [])).toEqual([]);
  });
});
