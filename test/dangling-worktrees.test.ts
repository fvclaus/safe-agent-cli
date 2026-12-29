import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClaudeSession } from '../src/claude-sessions.js';
import { ErrorWithFixCommands } from '../src/launch-log.js';
import { parseStatus, resolveDanglingWorktrees } from '../src/worktrees/dangling-worktrees.js';
import {
  checklistRowOf,
  ignoredSummary,
  lossesOf,
  visibleRange,
  type DanglingWorktree,
} from '../src/worktrees/dangling-worktrees-prompt.js';
import { parseWorktreeList } from '../src/worktrees/git-worktrees.js';
import { ghGraphql } from '../src/worktrees/github-lookup.js';

// Real git repositories, with a stand-in for GitHub's answers.

interface FakePullRequest {
  number: number;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  commits: string[];
  fork?: boolean;
}

let root: string;
let repo: string;
let github: { branches: Map<string, string>; pullRequests: Map<string, FakePullRequest[]>; mergedCommits: Set<string> };
let requests: number;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function commit(cwd: string, file: string): string {
  writeFileSync(join(cwd, file), file);
  git(cwd, 'add', '-f', file);
  git(cwd, 'commit', '-qm', file);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** Answers a query by the selection behind each alias, as GitHub would. */
async function fakeGraphql(body: string): Promise<string> {
  requests++;
  const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, string> };
  const repository: Record<string, unknown> = { nameWithOwner: 'acme/app', defaultBranchRef: { name: 'main' } };
  for (const [, alias, field, variable] of query.matchAll(/(f\d+): (\w+)\(\w+: \$(v\d+)/g)) {
    const value = variables[variable!]!;
    if (field === 'pullRequests') {
      repository[alias!] = {
        nodes: (github.pullRequests.get(value) ?? []).map((pr) => ({
          number: pr.number,
          state: pr.state,
          headRepository: { nameWithOwner: pr.fork ? 'someone/app' : 'acme/app' },
          commits: { nodes: pr.commits.map((oid) => ({ commit: { oid } })) },
        })),
      };
    } else if (field === 'ref') {
      const oid = github.branches.get(value.replace('refs/heads/', ''));
      repository[alias!] = oid === undefined ? null : { target: { oid } };
    } else {
      repository[alias!] = { associatedPullRequests: { nodes: github.mergedCommits.has(value) ? [{ state: 'MERGED' }] : [] } };
    }
  }
  return JSON.stringify({ data: { repository } });
}

/** Records `branch` as pushed: a tracking ref here and, unless deleted there, a branch on GitHub. */
function push(branch: string, { deleted = false } = {}): void {
  const oid = git(repo, 'rev-parse', branch);
  git(repo, 'update-ref', `refs/remotes/origin/${branch}`, oid);
  if (!deleted) github.branches.set(branch, oid);
}

function addWorktree(name: string, ...args: string[]): string {
  const path = join(root, 'wt', name);
  git(repo, 'worktree', 'add', '-q', path, ...(args.length > 0 ? args : ['-b', name]));
  return path;
}

/** A worktree with one commit whose pull request was squash-merged and whose branch GitHub deleted. */
function addMerged(name: string, number = 1): string {
  const path = addWorktree(name);
  const oid = commit(path, `${name}.txt`);
  push(name, { deleted: true });
  github.pullRequests.set(name, [{ number, state: 'MERGED', commits: [oid] }]);
  return path;
}

interface RunOptions {
  choose?: (listed: DanglingWorktree[]) => boolean[] | null;
  cwd?: string;
  interactive?: boolean;
  sessions?: ClaudeSession[];
  lockPid?: (dir: string) => number | undefined;
}

async function run({ choose, cwd = repo, interactive = true, sessions = [], lockPid = () => undefined }: RunOptions = {}) {
  let listed: DanglingWorktree[] | undefined;
  const log: string[] = [];
  await resolveDanglingWorktrees(cwd, (level, msg) => log.push(`${level}: ${msg}`), { interactive }, {
    prompt: async (_, worktrees) => {
      listed = worktrees;
      return choose === undefined ? worktrees.map(() => false) : choose(worktrees);
    },
    runGraphql: fakeGraphql,
    claudeSessions: () => sessions,
    lockPid,
  });
  return { listed, log };
}

const all = (listed: DanglingWorktree[]) => listed.map(() => true);
const branches = () => git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'dangling-worktrees-')));
  repo = join(root, 'repo');
  mkdirSync(repo);
  github = { branches: new Map(), pullRequests: new Map(), mergedCommits: new Set() };
  requests = 0;
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  writeFileSync(join(repo, '.gitignore'), '.env\nnode_modules/\n');
  git(repo, 'add', '.gitignore');
  commit(repo, 'base.txt');
  push('main');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('when it runs', () => {
  test('asks GitHub nothing without a terminal, without other worktrees or for another host', async () => {
    expect(await run()).toEqual({ listed: undefined, log: [] });
    addMerged('done');
    expect(await run({ interactive: false })).toEqual({ listed: undefined, log: [] });
    git(repo, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/app.git');
    expect(await run()).toEqual({ listed: undefined, log: [] });
    expect(requests).toBe(0);
  });

  test('never lists the worktree it is launched from', async () => {
    const own = addMerged('done');
    expect((await run({ cwd: own })).listed).toBeUndefined();
    addMerged('other', 2);
    expect((await run({ cwd: own })).listed?.map((w) => w.branch)).toEqual(['other']);
  });
});

describe('what is listed', () => {
  test('a squash-merged branch, with nothing to lose', async () => {
    addMerged('done', 33);
    const { listed } = await run();
    expect(listed).toMatchObject([{ branch: 'done', reason: 'merged in PR #33', unmergedCommits: 0, uncommitted: [] }]);
    expect(checklistRowOf(listed![0]!)).toBe('normal');
  });

  test('a merged branch that still exists on GitHub', async () => {
    addMerged('done');
    push('done');
    expect((await run()).listed).toHaveLength(1);
  });

  test('a merged branch behind its pull request, whose newer commits this clone lacks', async () => {
    addMerged('done');
    github.pullRequests.get('done')![0]!.commits.push('f'.repeat(40));
    expect((await run()).listed).toMatchObject([{ reason: 'merged in PR #1', unmergedCommits: 0 }]);
  });

  test('commits made after the merge count as unmerged', async () => {
    const path = addMerged('done');
    commit(path, 'later.txt');
    const { listed } = await run();
    expect(listed).toMatchObject([{ reason: 'merged in PR #1', unmergedCommits: 1 }]);
    expect(checklistRowOf(listed![0]!)).toBe('space-only');
  });

  test('a branch deleted without a merge, with its commits as unmerged', async () => {
    commit(addWorktree('dropped'), 'x.txt');
    push('dropped', { deleted: true });
    expect((await run()).listed).toMatchObject([{ reason: 'its branch was deleted on GitHub', unmergedCommits: 1 }]);
  });

  test('two worktrees with the same unmerged commit do not vouch for each other', async () => {
    commit(addWorktree('one'), 'x.txt');
    addWorktree('two', '-b', 'two', 'one');
    push('one', { deleted: true });
    push('two', { deleted: true });
    expect((await run()).listed?.map((w) => w.unmergedCommits)).toEqual([1, 1]);
  });

  test('not a branch that was never pushed, even when it tracks the default branch', async () => {
    commit(addWorktree('fresh'), 'x.txt');
    addWorktree('tracking', '--track', '-b', 'tracking', 'origin/main');
    expect(await run()).toEqual({ listed: undefined, log: ['ok: no dangling worktrees'] });
  });

  test('not a new branch with the name of an old merged one', async () => {
    addWorktree('fix');
    github.pullRequests.set('fix', [{ number: 1, state: 'MERGED', commits: ['e'.repeat(40)] }]);
    expect((await run()).listed).toBeUndefined();
  });

  test('not a new branch that got the old one of its name through a merge commit', async () => {
    git(repo, 'checkout', '-qb', 'fix');
    const old = commit(repo, 'old.txt');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'fix');
    git(repo, 'branch', '-D', 'fix');
    push('main');
    addWorktree('fix');
    github.pullRequests.set('fix', [{ number: 1, state: 'MERGED', commits: [old] }]);
    expect((await run()).listed).toBeUndefined();
  });

  test("not a branch with an open pull request, but a fork's one of the same name does not count", async () => {
    addMerged('done');
    const pullRequests = github.pullRequests.get('done')!;
    pullRequests.push({ number: 2, state: 'OPEN', commits: [], fork: true });
    expect((await run()).listed).toHaveLength(1);
    pullRequests.push({ number: 3, state: 'OPEN', commits: [] });
    expect((await run()).listed).toBeUndefined();
  });

  test('not a branch that was pushed to again after its merge', async () => {
    commit(addMerged('done'), 'later.txt');
    push('done');
    expect((await run()).listed).toBeUndefined();
  });

  test('not the default branch', async () => {
    git(repo, 'checkout', '-qb', 'work');
    addWorktree('main', 'main');
    github.branches.delete('main');
    expect((await run()).listed).toBeUndefined();
  });

  test('every worktree without a branch, with the commits found nowhere else', async () => {
    addWorktree('at-main', '--detach', 'main');
    const path = addWorktree('own', '--detach', 'main');
    github.mergedCommits.add(commit(path, 'merged.txt'));
    const head = commit(path, 'unmerged.txt');
    expect((await run()).listed).toMatchObject([
      { branch: undefined, unmergedCommits: 0 },
      { branch: undefined, reason: `no branch, at ${head.slice(0, 7)}`, unmergedCommits: 1 },
    ]);
  });

  test('a commit in a branch that GitHub still has is not lost; in one it no longer has, it is', async () => {
    git(repo, 'checkout', '-qb', 'feature');
    commit(repo, 'x.txt');
    push('feature');
    addWorktree('look', '--detach', 'feature');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'branch', '-D', 'feature');
    expect((await run()).listed).toMatchObject([{ unmergedCommits: 0 }]);
    github.branches.delete('feature');
    expect((await run()).listed).toMatchObject([{ unmergedCommits: 1 }]);
  });
});

describe('what is shown about its folder', () => {
  test('uncommitted changes are a loss, ignored files are not', async () => {
    const path = addMerged('done');
    writeFileSync(join(path, 'base.txt'), 'changed');
    writeFileSync(join(path, 'new file'), '');
    mkdirSync(join(path, 'node_modules'));
    writeFileSync(join(path, 'node_modules/x'), '');
    writeFileSync(join(path, '.env'), '');
    const [worktree] = (await run()).listed!;
    expect(lossesOf(worktree!)).toEqual(['2 uncommitted changes']);
    expect(worktree!.ignored).toEqual(['.env', 'node_modules/']);
  });

  test('untracked files count even when git is configured to hide them', async () => {
    writeFileSync(join(addMerged('done'), 'new'), '');
    git(repo, 'config', 'status.showUntrackedFiles', 'no');
    expect((await run()).listed![0]!.uncommitted).toEqual(['?? new']);
  });

  test('a worktree in use can not be chosen', async () => {
    git(repo, 'worktree', 'lock', '--reason', 'agent running', addMerged('locked'));
    const session = addMerged('session', 2);
    const pid = addMerged('pid', 3);
    const outer = addMerged('outer', 4);
    git(repo, 'worktree', 'add', '-q', '-b', 'inner', join(outer, 'inner'));
    addMerged('free', 5);
    const { listed } = await run({
      sessions: [{ label: '"Fix\nit"', cwd: join(session, 'src') }],
      lockPid: (dir) => (dir === pid ? 42 : undefined),
    });
    expect(Object.fromEntries(listed!.map((w) => [w.branch, w.blocked]))).toEqual({
      locked: 'locked: agent running',
      session: 'in use by the Claude session "Fix it"',
      pid: 'in use by a safe-agent-cli session (pid 42)',
      outer: `contains the worktree ${join(outer, 'inner')}`,
      free: undefined,
    });
    expect(listed!.map(checklistRowOf).filter((row) => row === 'fixed')).toHaveLength(4);
  });

  test('no prompt when every one of them is in use', async () => {
    const path = addMerged('done');
    git(repo, 'worktree', 'lock', path);
    const { listed, log } = await run();
    expect(listed).toBeUndefined();
    expect(log).toEqual([
      `skip: dangling worktree ${path} (merged in PR #1) can't be deleted now: locked with git worktree lock`,
    ]);
  });
});

describe('what is deleted', () => {
  test('the chosen worktrees with their branches, and nothing else', async () => {
    const done = addMerged('done');
    const kept = addMerged('kept', 2);
    const { log } = await run({ choose: (listed) => listed.map((w) => w.branch === 'done') });
    expect([existsSync(done), existsSync(kept)]).toEqual([false, true]);
    expect(branches()).toEqual(['kept', 'main']);
    expect(log).toEqual([`ok: deleted the worktree ${done} and its branch done`, 'skip: kept 1 dangling worktree(s)']);
  });

  test('uncommitted changes that were shown', async () => {
    const path = addMerged('done');
    writeFileSync(join(path, 'new'), '');
    await run({ choose: all });
    expect(existsSync(path)).toBe(false);
  });

  test('a worktree without a branch, and one whose folder is gone', async () => {
    const detached = addWorktree('detached', '--detach', 'main');
    rmSync(addMerged('gone'), { recursive: true });
    const { listed } = await run({ choose: all });
    expect(listed!.map((w) => w.missing)).toEqual([false, true]);
    expect(existsSync(detached)).toBe(false);
    expect(branches()).toEqual(['main']);
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  test('not one that changed or came into use while the list was open', async () => {
    const paths = { written: addMerged('written'), committed: addMerged('committed', 2), locked: addMerged('locked', 3) };
    const { log } = await run({
      choose: (listed) => {
        writeFileSync(join(paths.written, 'new'), '');
        commit(paths.committed, 'new.txt');
        git(repo, 'worktree', 'lock', paths.locked);
        return all(listed);
      },
    });
    expect(Object.values(paths).every((path) => existsSync(path))).toBe(true);
    expect(log.sort()).toEqual([
      `warning: could not delete the worktree ${paths.committed}: it changed while the list was open`,
      `warning: could not delete the worktree ${paths.locked}: locked with git worktree lock`,
      `warning: could not delete the worktree ${paths.written}: it changed while the list was open`,
    ]);
  });

  test('nothing on Ctrl+C, which stops the launch', async () => {
    const path = addMerged('done');
    await expect(run({ choose: () => null })).rejects.toThrow('aborted');
    expect(existsSync(path)).toBe(true);
  });
});

describe('gh', () => {
  async function runWith(script: string | undefined): Promise<unknown> {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    if (script !== undefined) {
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, 'gh'), 0o755);
    }
    return ghGraphql({ PATH: script === undefined ? bin : `${bin}:${process.env['PATH']}` })('{}').catch((e: unknown) => e);
  }

  test('gets the query on stdin', async () => {
    expect(await runWith('echo "$*"; cat')).toBe('api graphql --hostname github.com --input -\n{}');
  });

  test('missing', async () => {
    expect(String(await runWith(undefined))).toContain('gh is not on PATH');
  });

  test('logged out names the login command', async () => {
    const error = await runWith('exit 4');
    expect(error).toBeInstanceOf(ErrorWithFixCommands);
    expect((error as ErrorWithFixCommands).commands).toEqual(['gh auth login --hostname github.com']);
  });

  test('any other failure is reported with what gh said', async () => {
    expect(String(await runWith('echo "gh: offline" >&2; exit 1'))).toContain('gh: offline');
  });
});

describe('parsing and display', () => {
  test('git worktree list', () => {
    const list =
      'worktree /nowhere/a b\0HEAD 1\0branch refs/heads/x/y\0\0worktree /\0HEAD 2\0detached\0locked\0\0worktree /nowhere/c\0bare\0\0';
    expect(parseWorktreeList(list)).toEqual([
      { path: '/nowhere/a b', head: '1', branch: 'x/y', locked: undefined, missing: true },
      { path: '/', head: '2', branch: undefined, locked: '', missing: false },
      { path: '/nowhere/c', head: undefined, branch: undefined, locked: undefined, missing: true },
    ]);
  });

  test('git status: a rename is one change', () => {
    expect(parseStatus('R  new\0old\0?? a\0!! dir/\0!! .env\0')).toEqual({
      uncommitted: ['R  new', '?? a'],
      ignored: ['.env', 'dir/'],
    });
  });

  test('long lists are cut to what fits', () => {
    expect(visibleRange(3, 0, 5)).toEqual({ start: 0, end: 3 });
    expect(visibleRange(10, 0, 4)).toEqual({ start: 0, end: 4 });
    expect(visibleRange(10, 5, 4)).toEqual({ start: 3, end: 7 });
    expect(visibleRange(10, 9, 4)).toEqual({ start: 6, end: 10 });
    expect(ignoredSummary(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe('a, b, c, d, e +2 more');
  });
});
