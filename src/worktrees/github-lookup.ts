import { spawn } from 'node:child_process';
import type { GithubRepo } from '../git-remote.js';
import { ErrorWithFixCommands } from '../launch-log.js';

// What GitHub knows about the branches and commits of worktrees, asked through
// the gh CLI. Git alone can't answer it: a squash or rebase merge leaves no
// trace of the branch in the base branch, and the remote-tracking refs of
// deleted branches stay until the next prune.

export interface PullRequest {
  number: number;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  /** Whether its branch lives in the queried repository rather than in a fork. */
  sameRepo: boolean;
  /** The ids of its last 100 commits. */
  commits: ReadonlySet<string>;
}

export interface GithubFacts {
  defaultBranch: string | undefined;
  /** The latest pull requests per asked branch name. */
  pullRequests: ReadonlyMap<string, PullRequest[]>;
  /** The commit each asked branch points at on GitHub; branches that don't exist there are missing. */
  branchHeads: ReadonlyMap<string, string>;
  /** The asked commits that belong to a merged pull request. */
  mergedCommits: ReadonlySet<string>;
}

export interface GithubQuestions {
  /** Branches to look up with their pull requests. */
  branches: readonly string[];
  /** Branches of which only the head is needed. */
  heads: readonly string[];
  commits: readonly string[];
}

/** Runs `gh api graphql` with `body` on stdin and returns its stdout. */
export type RunGraphql = (body: string) => Promise<string>;

const TIMEOUT_MS = 20_000;
const FIELDS_PER_REQUEST = 25;

/** `gh api graphql` with `env` on top of this process's environment. Throws when gh is missing, logged out or fails. */
export function ghGraphql(env: Record<string, string>): RunGraphql {
  return (body) =>
    new Promise((resolve, reject) => {
      const child = spawn('gh', ['api', 'graphql', '--hostname', 'github.com', '--input', '-'], {
        env: { ...process.env, ...env, GH_PROMPT_DISABLED: '1' },
        timeout: TIMEOUT_MS,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.on('error', (e: NodeJS.ErrnoException) => {
        reject(
          new Error(
            e.code === 'ENOENT'
              ? 'checking for dangling worktrees needs the GitHub CLI, but gh is not on PATH. Install it: https://cli.github.com'
              : `could not run gh to check for dangling worktrees: ${e.message}`,
          ),
        );
      });
      child.on('close', (code, signal) => {
        if (code === 0) return resolve(stdout);
        // gh exits with 4 when it has no credentials.
        if (code === 4 || /HTTP 401/.test(stderr)) {
          return reject(
            new ErrorWithFixCommands('checking for dangling worktrees needs the GitHub CLI, but gh is not logged in. Log in with:', [
              'gh auth login --hostname github.com',
            ]),
          );
        }
        const reason = signal !== null ? `gh did not answer within ${TIMEOUT_MS / 1000} seconds` : stderr.trim() || `gh exited with code ${code}`;
        reject(new Error(`could not look up this repository's worktree branches on GitHub: ${reason}`));
      });
      // A gh that exits without reading its input is reported by its exit code.
      child.stdin.on('error', () => {});
      child.stdin.end(body);
    });
}

interface Field {
  type: 'String!' | 'GitObjectID!';
  value: string;
  /** The GraphQL selection, given the name of the variable holding `value`. */
  select: (variable: string) => string;
  read: (result: unknown, repository: Repository) => void;
}

interface PullRequestNode {
  number: number;
  state: PullRequest['state'];
  headRepository: { nameWithOwner: string } | null;
  commits: { nodes: { commit: { oid: string } }[] };
}

interface Repository extends Record<string, unknown> {
  /** Its current name, which the remote URL lacks after a rename. */
  nameWithOwner: string;
  defaultBranchRef: { name: string } | null;
}

interface GraphqlAnswer {
  data?: { repository?: Repository | null };
}

export async function lookUpOnGithub(repo: GithubRepo, questions: GithubQuestions, run: RunGraphql): Promise<GithubFacts> {
  const pullRequests = new Map<string, PullRequest[]>();
  const branchHeads = new Map<string, string>();
  const mergedCommits = new Set<string>();

  const fields: Field[] = [
    ...questions.branches.map((branch): Field => ({
      type: 'String!',
      value: branch,
      select: (v) =>
        `pullRequests(headRefName: ${v}, first: 10, orderBy: {field: UPDATED_AT, direction: DESC}) ` +
        '{ nodes { number state headRepository { nameWithOwner } commits(last: 100) { nodes { commit { oid } } } } }',
      read: (result, { nameWithOwner }) => {
        const { nodes } = result as { nodes: PullRequestNode[] };
        pullRequests.set(
          branch,
          nodes.map((node) => ({
            number: node.number,
            state: node.state,
            sameRepo: node.headRepository?.nameWithOwner === nameWithOwner,
            commits: new Set(node.commits.nodes.map(({ commit }) => commit.oid)),
          })),
        );
      },
    })),
    ...[...new Set([...questions.branches, ...questions.heads])].map((branch): Field => ({
      type: 'String!',
      value: `refs/heads/${branch}`,
      select: (v) => `ref(qualifiedName: ${v}) { target { oid } }`,
      read: (result) => {
        const ref = result as { target: { oid: string } } | null;
        if (ref !== null) branchHeads.set(branch, ref.target.oid);
      },
    })),
    ...questions.commits.map((oid): Field => ({
      type: 'GitObjectID!',
      value: oid,
      select: (v) => `object(oid: ${v}) { ... on Commit { associatedPullRequests(first: 10) { nodes { state } } } }`,
      read: (result) => {
        const commit = result as { associatedPullRequests: { nodes: { state: string }[] } } | null;
        if (commit?.associatedPullRequests.nodes.some(({ state }) => state === 'MERGED')) mergedCommits.add(oid);
      },
    })),
  ];

  const chunks: Field[][] = [];
  for (let i = 0; i === 0 || i < fields.length; i += FIELDS_PER_REQUEST) chunks.push(fields.slice(i, i + FIELDS_PER_REQUEST));

  const defaultBranches = await Promise.all(
    chunks.map(async (chunk) => {
      const declarations = chunk.map((field, i) => `, $v${i}: ${field.type}`).join('');
      const selections = chunk.map((field, i) => `f${i}: ${field.select(`$v${i}`)}`).join('\n');
      const answer = await run(
        JSON.stringify({
          query:
            `query($owner: String!, $name: String!${declarations}) { repository(owner: $owner, name: $name) ` +
            `{ nameWithOwner defaultBranchRef { name }\n${selections} } }`,
          variables: { owner: repo.owner, name: repo.name, ...Object.fromEntries(chunk.map((field, i) => [`v${i}`, field.value])) },
        }),
      );
      const repository = (JSON.parse(answer) as GraphqlAnswer).data?.repository;
      if (repository == null) throw new Error(`GitHub returned nothing for ${repo.owner}/${repo.name}`);
      chunk.forEach((field, i) => field.read(repository[`f${i}`], repository));
      return repository.defaultBranchRef?.name;
    }),
  );
  return { defaultBranch: defaultBranches[0], pullRequests, branchHeads, mergedCommits };
}
