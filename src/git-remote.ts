import { spawnSync } from 'node:child_process';

/**
 * The absolute `.git` location governing `cwd`, or undefined outside a git repository.
 * Git searches every parent directory (and honours `GIT_DIR`), so this can point well above `cwd`.
 */
export function gitDir(cwd: string = process.cwd()): string | undefined {
  const result = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { cwd, encoding: 'utf8' });
  if (result.status !== 0) return undefined;
  const dir = result.stdout.trim();
  return dir.length > 0 ? dir : undefined;
}

/** Whether the current working directory is inside a git repository (worktrees and submodules included). */
export function isGitRepo(): boolean {
  return gitDir() !== undefined;
}

/** Explains which `.git` made the launcher treat the cwd as a git repository, for error messages. */
export function gitRepoDetectedMessage(dir: string): string {
  return `this directory is a git repository (git found ${dir})`;
}

/** Whether GitHub integration must be on: it's a git repo and GitHub integration isn't enabled. */
export function missingMandatoryGithub(githubEnabled: boolean, gitRepo: boolean): boolean {
  return gitRepo && !githubEnabled;
}

/** The `origin` remote URL of the repo `cwd` belongs to, or undefined if there is none. */
export function getOriginUrl(cwd: string = process.cwd()): string | undefined {
  const result = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' });
  if (result.status !== 0) return undefined;
  const url = result.stdout.trim();
  return url.length > 0 ? url : undefined;
}

/** Matches both https://github.com/ORG/repo and git@github.com:ORG/repo. */
export function parseGithubOwner(url: string): string | undefined {
  const match = url.match(/github\.com[/:]([\w.-]+)\//);
  return match?.[1];
}

export interface GithubRepo {
  owner: string;
  name: string;
}

/** The github.com repository a remote URL (https, ssh or git@github.com:) points at. */
export function parseGithubRepo(url: string): GithubRepo | undefined {
  const match = url.match(/(?:^|[@/.])github\.com(?::\d+)?[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  return match?.[1] !== undefined && match[2] !== undefined ? { owner: match[1], name: match[2] } : undefined;
}
