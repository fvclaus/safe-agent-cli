import { runOrThrow } from '../run-command.js';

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

const NOT_FOUND_MARKER = 'No secrets found';

/**
 * Whether a global "github" service secret is configured. Throws if `sbx
 * secret ls` itself fails to run — this never silently degrades to "not
 * configured", matching this codebase's general error-handling stance.
 */
export async function isGithubConfiguredGlobally(): Promise<boolean> {
  const listing = await runOrThrow(['sbx', 'secret', 'ls', '--service', 'github', '--global'], 'sbx secret ls');
  return !listing.includes(NOT_FOUND_MARKER);
}
