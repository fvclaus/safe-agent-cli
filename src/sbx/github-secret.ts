import { spawnSync } from 'node:child_process';

// sbx (Docker Sandboxes) proxies GitHub credentials into the container itself
// — sbx-claude-code-generic never runs its own setupGithubIntegration (see
// integrations/github.ts) here. All we need is whether a "github" service
// secret is configured, so the right github-scoped fragment (see
// fragments/github-sbx.md) can be selected. `sbx secret ls` has no JSON
// output, so presence is detected by text-matching its "No secrets found"
// message rather than parsing a table.
//
// Only the global scope is checked. A secret scoped to one sandbox (`sbx
// secret set --sandbox`) would need the sandbox's name, which is the generic
// script's business, and `sbx secret ls --sandbox X` does not fall back to
// global secrets anyway — so such a secret is not seen here.

const NOT_FOUND_MARKER = 'No secrets found';

/**
 * Whether a global "github" service secret is configured. Throws if `sbx
 * secret ls` itself fails to run — this never silently degrades to "not
 * configured", matching this codebase's general error-handling stance.
 */
export function isGithubConfiguredGlobally(): boolean {
  const args = ['secret', 'ls', '--service', 'github', '--global'];
  const result = spawnSync('sbx', args, { encoding: 'utf8' });
  if (result.error) {
    throw new Error(`failed to run sbx secret ls: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`sbx ${args.join(' ')} exited with code ${result.status}: ${result.stderr}`);
  }
  return !result.stdout.includes(NOT_FOUND_MARKER);
}
