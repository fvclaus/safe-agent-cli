import { stripVTControlCharacters } from 'node:util';
import { liveClaudeSessions, type ClaudeSession } from '../claude-sessions.js';
import type { ChecklistOutcome } from '../checklist.js';
import { getOriginUrl, parseGithubRepo } from '../git-remote.js';
import type { Log } from '../launch-log.js';
import { displayPath, isWithin } from '../paths.js';
import { runningSessionPid } from '../session-lock.js';
import { promptDanglingWorktrees, type DanglingWorktree } from './dangling-worktrees-prompt.js';
import { git, listWorktrees, type Worktree, type Worktrees } from './git-worktrees.js';
import { ghGraphql, lookUpOnGithub, type GithubFacts, type PullRequest, type RunGraphql } from './github-lookup.js';

// Every launch in a terminal lists the repository's worktrees that have served
// their purpose and lets the user delete them, with their local branches:
//
//   - the branch was merged through a pull request,
//   - the branch was on GitHub and no longer is, or
//   - the worktree has no branch (detached HEAD).
//
// A branch that was never pushed is not listed: it may hold new work. Work a
// deletion would lose is spelled out, and only a deliberate Space selects it.

/** Commits looked up on GitHub per worktree without a branch; more count as unmerged. */
const MAX_COMMIT_LOOKUPS = 50;

const lines = (text: string) => text.split('\n').filter((line) => line !== '');

/** The commits of `head` that none of `refs` contains, newest first. */
async function commitsOutside(cwd: string, head: string, refs: readonly string[]): Promise<string[]> {
  const result = await git(cwd, ['rev-list', head, '--not', ...refs, '--']);
  if (!result.ok) throw new Error(`could not list the commits of ${head}: ${result.reason}`);
  return lines(result.stdout);
}

interface TrackingRef {
  branch: string;
  oid: string;
}

/** origin's branches as of the last fetch, or those of them that contain `commit`. */
async function trackingRefs(cwd: string, commit?: string): Promise<TrackingRef[]> {
  const contains = commit === undefined ? [] : ['--contains', commit];
  const refs = await git(cwd, ['for-each-ref', '--format=%(objectname) %(refname:lstrip=3)', ...contains, 'refs/remotes/origin']);
  return lines(refs.stdout)
    .map((line) => ({ oid: line.slice(0, line.indexOf(' ')), branch: line.slice(line.indexOf(' ') + 1) }))
    .filter(({ branch }) => branch !== 'HEAD');
}

/** The branch on origin that `branch` is configured to track. */
async function upstreamOnOrigin(cwd: string, branch: string): Promise<string | undefined> {
  if ((await git(cwd, ['config', '--get', `branch.${branch}.remote`])).stdout.trim() !== 'origin') return undefined;
  const merge = (await git(cwd, ['config', '--get', `branch.${branch}.merge`])).stdout.trim();
  return merge.startsWith('refs/heads/') ? merge.slice('refs/heads/'.length) : undefined;
}

interface MergedPullRequest {
  number: number;
  /** The newest commit of the worktree that belongs to it. */
  commit: string;
}

/**
 * The merged pull request the worktree's history belongs to. Only commits the branch made itself (first parents)
 * are compared, so a new branch that reuses an old name doesn't match through the commits it got from its base.
 */
async function mergedPullRequest(
  cwd: string,
  head: string,
  pullRequests: readonly PullRequest[],
): Promise<(MergedPullRequest & { commits: ReadonlySet<string> }) | undefined> {
  const merged = pullRequests.filter(({ state }) => state === 'MERGED');
  if (merged.length === 0) return undefined;
  const history = await git(cwd, ['rev-list', '--first-parent', head, '--']);
  for (const commit of lines(history.stdout)) {
    const pr = merged.find(({ commits }) => commits.has(commit));
    if (pr !== undefined) return { number: pr.number, commit, commits: pr.commits };
  }
  return undefined;
}

interface Verdict {
  reason: string;
  merged?: MergedPullRequest;
}

/** Why the worktree on `branch` is dangling, or undefined when it isn't. */
async function judgeBranch(
  cwd: string,
  head: string,
  { branch, upstream }: { branch: string; upstream: string | undefined },
  tracked: ReadonlySet<string>,
  facts: GithubFacts,
): Promise<Verdict | undefined> {
  if (branch === facts.defaultBranch) return undefined;
  const ownUpstream = upstream === facts.defaultBranch ? undefined : upstream;
  const names = [...new Set([branch, ...(ownUpstream === undefined ? [] : [ownUpstream])])];
  const pullRequests = names.flatMap((name) => facts.pullRequests.get(name) ?? []);
  if (pullRequests.some(({ state, sameRepo }) => state === 'OPEN' && sameRepo)) return undefined;

  const heads = names.flatMap((name) => facts.branchHeads.get(name) ?? []);
  const merged = await mergedPullRequest(cwd, head, pullRequests);
  // A branch that is still on GitHub with newer commits than its merged pull request is being worked on.
  if (merged !== undefined && heads.every((oid) => merged.commits.has(oid))) {
    return { reason: `merged in PR #${merged.number}`, merged };
  }
  const wasPushed = ownUpstream !== undefined || names.some((name) => tracked.has(name));
  return wasPushed && heads.length === 0 ? { reason: 'its branch was deleted on GitHub' } : undefined;
}

/** `git status` lines, split into uncommitted changes and ignored paths. */
export function parseStatus(porcelain: string): { uncommitted: string[]; ignored: string[] } {
  const uncommitted: string[] = [];
  const ignored: string[] = [];
  const entries = porcelain.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry === '') continue;
    if (entry.startsWith('!! ')) {
      ignored.push(entry.slice(3));
      continue;
    }
    uncommitted.push(entry);
    // A rename or copy is followed by its original path.
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  const isFolder = (path: string) => path.endsWith('/');
  return { uncommitted, ignored: [...ignored.filter((p) => !isFolder(p)), ...ignored.filter(isFolder)] };
}

type LocalState = Pick<DanglingWorktree, 'uncommitted' | 'ignored' | 'blocked'>;

export interface DanglingWorktreesDeps {
  prompt: (projectRoot: string, worktrees: DanglingWorktree[]) => Promise<ChecklistOutcome>;
  runGraphql: RunGraphql;
  claudeSessions: () => ClaudeSession[];
  /** The pid of a session holding the session lock of `dir`. */
  lockPid: (dir: string) => number | undefined;
}

/** Text from elsewhere (lock reasons, session names, git's errors) made safe to print on one line. */
function singleLine(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
}

/** The state of the worktree's folder: what is in it and who uses it. */
async function inspect(worktree: Worktree, all: Worktrees, deps: DanglingWorktreesDeps): Promise<LocalState> {
  const state: LocalState = { uncommitted: [], ignored: [], blocked: undefined };
  if (worktree.locked !== undefined) {
    state.blocked = worktree.locked === '' ? 'locked with git worktree lock' : `locked: ${worktree.locked}`;
  }
  if (worktree.missing) return state;

  const status = await git(worktree.path, [
    '--no-optional-locks', 'status', '--porcelain', '-z', '--ignored', '--untracked-files=normal', '--ignore-submodules=none',
  ]);
  if (status.ok) Object.assign(state, parseStatus(status.stdout));
  else state.blocked ??= `git status failed: ${status.reason}`;

  const nested = [all.main, ...all.linked].find((other) => other.path !== worktree.path && isWithin(other.path, worktree.path));
  if (nested !== undefined) state.blocked ??= `contains the worktree ${nested.path}`;
  const session = deps.claudeSessions().find(({ cwd }) => isWithin(cwd, worktree.path));
  if (session !== undefined) state.blocked ??= `in use by the Claude session ${session.label}`;
  const pid = deps.lockPid(worktree.path);
  if (pid !== undefined) state.blocked ??= `in use by a safe-agent-cli session (pid ${pid})`;
  if (state.blocked !== undefined) state.blocked = singleLine(state.blocked);
  return state;
}

/** The worktrees to judge: linked, with a commit checked out, not the launch folder's own one. */
function candidatesOf(worktrees: Worktrees): (Worktree & { head: string })[] {
  // A branch without a commit yet has an all-zero HEAD.
  return worktrees.linked.flatMap((w) =>
    w.path !== worktrees.own && w.head !== undefined && !/^0+$/.test(w.head) ? [{ ...w, head: w.head }] : [],
  );
}

async function findDanglingWorktrees(
  cwd: string,
  worktrees: Worktrees,
  lookUp: (questions: Parameters<typeof lookUpOnGithub>[1]) => Promise<GithubFacts>,
  deps: DanglingWorktreesDeps,
): Promise<DanglingWorktree[]> {
  const candidates = await Promise.all(
    candidatesOf(worktrees).map(async (worktree) => ({
      worktree,
      upstream: worktree.branch === undefined ? undefined : await upstreamOnOrigin(cwd, worktree.branch),
    })),
  );
  const [branchList, tracking, originHead] = await Promise.all([
    git(cwd, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads']),
    trackingRefs(cwd),
    git(cwd, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD']),
  ]);
  const localBranches = lines(branchList.stdout);
  const defaultRefs = originHead.ok ? ['refs/remotes/origin/HEAD'] : [];

  // The branches on GitHub that may still hold a worktree's own commits, and
  // the commits of worktrees without a branch.
  const heads = new Set<string>();
  const commits = new Set<string>();
  const checkedOut = new Set(candidates.map(({ worktree }) => worktree.branch));
  const otherBranches = localBranches.filter((branch) => !checkedOut.has(branch)).map((branch) => `refs/heads/${branch}`);
  for (const { worktree } of candidates) {
    const own = await commitsOutside(cwd, worktree.head, [...defaultRefs, ...otherBranches]);
    const oldest = own.at(-1);
    if (oldest === undefined) continue;
    for (const { branch } of await trackingRefs(cwd, oldest)) heads.add(branch);
    if (worktree.branch === undefined) for (const oid of own.slice(0, MAX_COMMIT_LOOKUPS)) commits.add(oid);
  }

  const facts = await lookUp({
    branches: [...new Set(candidates.flatMap(({ worktree, upstream }) => [worktree.branch, upstream]).filter((b) => b !== undefined))],
    heads: [...heads],
    commits: [...commits],
  });

  const tracked = new Set(tracking.map(({ branch }) => branch));
  const judged = await Promise.all(
    candidates.map(async ({ worktree, upstream }) => {
      const { branch, head } = worktree;
      const verdict: Verdict | undefined = branch === undefined
        ? { reason: `no branch, at ${head.slice(0, 7)}` }
        : await judgeBranch(cwd, head, { branch, upstream }, tracked, facts);
      return { worktree, verdict };
    }),
  );
  const dangling = judged.flatMap(({ worktree, verdict }) => (verdict === undefined ? [] : [{ worktree, verdict }]));

  // Commits are safe in the default branch, in a branch that GitHub has as we
  // know it, and in a local branch that is not itself up for deletion.
  const listedBranches = new Set(dangling.map(({ worktree }) => worktree.branch));
  const safeRefs = [
    ...tracking
      .filter(({ branch, oid }) => branch === facts.defaultBranch || facts.branchHeads.get(branch) === oid)
      .map(({ branch }) => `refs/remotes/origin/${branch}`),
    ...localBranches.filter((branch) => !listedBranches.has(branch)).map((branch) => `refs/heads/${branch}`),
  ];
  return Promise.all(dangling.map(async ({ worktree, verdict }) => ({
    path: worktree.path,
    head: worktree.head,
    branch: worktree.branch,
    reason: verdict.reason,
    missing: worktree.missing,
    unmergedCommits: (await commitsOutside(cwd, worktree.head, [...safeRefs, ...(verdict.merged ? [verdict.merged.commit] : [])]))
      .filter((oid) => !facts.mergedCommits.has(oid)).length,
    ...(await inspect(worktree, worktrees, deps)),
  })));
}

/** Deletes the worktree and its branch unless something changed since `shown`. Returns why it was kept, if so. */
async function removeWorktree(cwd: string, shown: DanglingWorktree, deps: DanglingWorktreesDeps): Promise<string | undefined> {
  const worktrees = await listWorktrees(cwd);
  const current = worktrees?.linked.find(({ path }) => path === shown.path);
  if (worktrees === undefined || current === undefined) return 'it is no longer a worktree of this repository';
  const state = await inspect(current, worktrees, deps);
  if (state.blocked !== undefined) return state.blocked;
  if (current.head !== shown.head || current.branch !== shown.branch || state.uncommitted.join('\0') !== shown.uncommitted.join('\0')) {
    return 'it changed while the list was open';
  }
  const force = shown.uncommitted.length > 0 ? ['--force'] : [];
  const removed = await git(cwd, ['worktree', 'remove', ...force, shown.path]);
  if (!removed.ok) return removed.reason;
  if (shown.branch === undefined) return undefined;
  // -D, since git doesn't know that a squash-merged branch is merged.
  const deleted = await git(cwd, ['branch', '-D', '--', shown.branch]);
  return deleted.ok ? undefined : `its folder is deleted, but its branch ${shown.branch} is not: ${deleted.reason}`;
}

export interface DanglingWorktreesOptions {
  /** Whether a terminal can show the prompt; without one nothing is checked. */
  interactive: boolean;
  /** Added to gh's environment: the launch's GitHub credentials, where it has some. */
  env?: Record<string, string>;
}

/**
 * Lists the dangling worktrees of `cwd`'s repository and deletes those the user checks. Throws when GitHub can't be
 * asked and when the user aborts. Does nothing without a terminal, for a repository that is not on GitHub and for
 * one without other worktrees.
 */
export async function resolveDanglingWorktrees(
  cwd: string,
  log: Log,
  options: DanglingWorktreesOptions,
  overrides: Partial<DanglingWorktreesDeps> = {},
): Promise<void> {
  if (!options.interactive) return;
  const repo = parseGithubRepo(getOriginUrl(cwd) ?? '');
  const worktrees = await listWorktrees(cwd);
  if (repo === undefined || worktrees === undefined || candidatesOf(worktrees).length === 0) return;
  const deps: DanglingWorktreesDeps = {
    prompt: promptDanglingWorktrees,
    runGraphql: ghGraphql(options.env ?? {}),
    claudeSessions: liveClaudeSessions,
    lockPid: runningSessionPid,
    ...overrides,
  };

  const found = await findDanglingWorktrees(cwd, worktrees, (questions) => lookUpOnGithub(repo, questions, deps.runGraphql), deps);
  if (found.length === 0) {
    log('ok', 'no dangling worktrees');
    return;
  }
  const show = (path: string) => displayPath(path, worktrees.main.path);
  // Nothing to choose: a prompt would only hold up the launch.
  if (found.every(({ blocked }) => blocked !== undefined)) {
    for (const { path, reason, blocked } of found) log('skip', `dangling worktree ${show(path)} (${reason}) can't be deleted now: ${blocked}`);
    return;
  }

  const outcome = await deps.prompt(worktrees.main.path, found);
  if (outcome === null) throw new Error('aborted at the list of dangling worktrees (Ctrl+C).');
  const chosen = found.filter((_, i) => outcome[i]);
  for (const worktree of chosen) {
    const kept = await removeWorktree(cwd, worktree, deps);
    if (kept !== undefined) log('warning', `could not delete the worktree ${show(worktree.path)}: ${kept}`);
    else log('ok', `deleted the worktree ${show(worktree.path)}${worktree.branch === undefined ? '' : ` and its branch ${worktree.branch}`}`);
  }
  if (chosen.length < found.length) log('skip', `kept ${found.length - chosen.length} dangling worktree(s)`);
}
