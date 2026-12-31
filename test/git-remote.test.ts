import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { gitDir, gitRepoDetectedMessage, isGitRepo, missingMandatoryGithub, parseGithubRepo } from '../src/git-remote.js';

function withCwd(run: () => void): void {
  const originalCwd = process.cwd();
  try {
    run();
  } finally {
    process.chdir(originalCwd);
  }
}

describe('gitDir', () => {
  test('points at the parent .git from a plain subdirectory', () => {
    withCwd(() => {
      const dir = mkdtempSync(join(tmpdir(), 'repo-'));
      try {
        spawnSync('git', ['init', '--quiet'], { cwd: dir });
        const sub = join(dir, 'empty-subdir');
        mkdirSync(sub);
        process.chdir(sub);
        expect(gitDir()).toBe(join(realpathSync(dir), '.git'));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  test('undefined outside a git repository', () => {
    withCwd(() => {
      const dir = mkdtempSync(join(tmpdir(), 'not-a-repo-'));
      try {
        process.chdir(dir);
        expect(gitDir()).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});


describe('missingMandatoryGithub', () => {
  test('true when in a git repo without GitHub integration enabled', () => {
    expect(missingMandatoryGithub(false, true)).toBe(true);
  });
});

describe('parseGithubRepo', () => {
  test.each([
    'https://github.com/acme/app.js.git',
    'https://github.com/acme/app.js',
    'https://github.com/acme/app.js/',
    'https://user@github.com/acme/app.js.git',
    'git@github.com:acme/app.js.git',
    'ssh://git@github.com/acme/app.js.git',
    'ssh://git@ssh.github.com:443/acme/app.js.git',
  ])('%s', (url) => {
    expect(parseGithubRepo(url)).toEqual({ owner: 'acme', name: 'app.js' });
  });

  test.each(['', 'https://gitlab.com/acme/app.git', 'https://notgithub.com/acme/app.git', '/srv/git/app.git'])('not GitHub: %p', (url) => {
    expect(parseGithubRepo(url)).toBeUndefined();
  });
});
