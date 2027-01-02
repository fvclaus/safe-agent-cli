import { ErrorWithFixCommands, type Log } from '../launch-log.js';
import { runCommand, runOrThrow } from '../run-command.js';

// sbx (Docker Sandboxes) proxies GitHub credentials into the container itself
// — no sbx launch runs its own setupGithubIntegration (see
// integrations/github.ts) here. All we need is whether a "github" service
// secret is configured, so the right github-scoped fragment (see
// fragments/github-sbx.md) can be selected. `sbx secret ls` has no JSON
// output, so presence is detected by text-matching its "No secrets found"
// message rather than parsing a table.
//
// Only the global scope is checked. A secret scoped to one sandbox (`sbx
// secret set --sandbox`) would need the sandbox's name, which the host steps
// do not know, and `sbx secret ls --sandbox X` does not fall back to
// global secrets anyway — so such a secret is not seen here.
//
// Whether GitHub accepts the secret can only be asked from inside a running
// sandbox, since sbx never shows it: verifyGithubToken does, once there is one.

const NOT_FOUND_MARKER = 'No secrets found';

async function hasGithubSecret(scope: readonly string[]): Promise<boolean> {
  const listing = await runOrThrow(['sbx', 'secret', 'ls', '--service', 'github', ...scope], 'sbx secret ls');
  return !listing.includes(NOT_FOUND_MARKER);
}

/**
 * Whether a global "github" service secret is configured. Throws if `sbx
 * secret ls` itself fails to run — this never silently degrades to "not
 * configured", matching this codebase's general error-handling stance.
 */
export async function isGithubConfiguredGlobally(): Promise<boolean> {
  return hasGithubSecret(['--global']);
}

// Answers 401 to a bad token and 200 to a good one or none, and does not count against the rate limit.
const PROBE_URL = 'https://api.github.com/rate_limit';

/**
 * Throws when GitHub rejects the token sbx's proxy adds to the sandbox's requests. It then rejects every request, even
 * for public repositories, so nothing that uses GitHub works in the sandbox. Any other unexpected answer is a
 * warning: it says nothing about the token.
 */
export async function verifyGithubToken(sandboxName: string, log: Log): Promise<void> {
  const result = await runCommand([
    'sbx', 'exec', sandboxName, 'curl', '-sS', '--max-time', '10', '-o', '/dev/null', '-w', '%{http_code}', PROBE_URL,
  ]);
  const status = result.stdout.trim();
  if (result.exitCode === 0 && status === '401') {
    const scope = (await hasGithubSecret(['--sandbox', sandboxName])) ? ` --sandbox ${sandboxName}` : '';
    throw new ErrorWithFixCommands(
      'GitHub rejects the token of the "github" sbx secret (HTTP status 401): it is invalid, expired or revoked. Store a working one with:',
      [`sbx secret set github${scope}`],
    );
  }
  if (result.exitCode !== 0 || status !== '200') {
    const reason = result.exitCode === 0 ? `HTTP status ${status}` : result.stderr.trim() || `exit code ${result.exitCode}`;
    log('warning', `could not check the GitHub token from inside the sandbox: ${reason}`);
    return;
  }
  log('ok', 'github: reachable from the sandbox, token not rejected');
}
