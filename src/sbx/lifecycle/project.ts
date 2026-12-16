import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome } from '../../claude-fragments.js';
import { sbxProjectRoot } from '../project-root.js';

/** The repository's minimal sandbox image: the image of sbx's Claude Code kit plus Node.js and what voice needs. */
export const DEFAULT_DOCKERFILE = fileURLToPath(new URL('../default.Dockerfile', import.meta.url));

/** Tag of the default image, which a project or user Dockerfile can build on (`FROM safe-agent-cli/default:latest`). */
export const DEFAULT_IMAGE = 'safe-agent-cli/default:latest';

export type DockerfileTier = 'project' | 'user' | 'default';

export interface ResolvedProject {
  /** The nearest folder at or above the launch folder holding a `.git` entry, else the launch folder: what sbx mounts. */
  projectRoot: string;
  /** The folder Claude starts in. */
  launchDir: string;
  sandboxName: string;
  tier: DockerfileTier;
  dockerfile: string;
  image: string;
}

function shortHash(text: string, length: number): string {
  return createHash('sha256').update(text).digest('hex').slice(0, length);
}

/** Lowercase letters, digits and single dashes, as sbx and docker names accept them. */
export function sanitizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** `claude-<folder>-<6 hex of the root path>`: two projects with the same folder name get different sandboxes. */
export function sandboxNameFor(projectRoot: string): string {
  // sbx names are at most 63 characters: 'claude-' + folder + '-' + 6 hex.
  const folder = sanitizeName(basename(projectRoot)).slice(0, 48).replace(/-+$/, '') || 'project';
  return `claude-${folder}-${shortHash(projectRoot, 6)}`;
}

/** The Dockerfile tiers, first match wins: the project's `sbx/Dockerfile`, the user's `sbxDockerfile`, the default. */
export function resolveDockerfile(
  projectRoot: string,
  sbxDockerfile: string | undefined,
  home: string = homedir(),
): { tier: DockerfileTier; dockerfile: string; image: string } {
  const projectDockerfile = join(projectRoot, 'sbx', 'Dockerfile');
  if (existsSync(projectDockerfile)) {
    return { tier: 'project', dockerfile: projectDockerfile, image: `safe-agent-cli/project-${shortHash(projectDockerfile, 8)}:latest` };
  }
  if (sbxDockerfile !== undefined) {
    const dockerfile = expandHome(sbxDockerfile, home);
    if (!existsSync(dockerfile)) {
      throw new Error(`sbxDockerfile in ~/.config/safe-agent-cli/settings.json does not exist: ${dockerfile}`);
    }
    return { tier: 'user', dockerfile, image: `safe-agent-cli/user-${shortHash(dockerfile, 8)}:latest` };
  }
  return { tier: 'default', dockerfile: DEFAULT_DOCKERFILE, image: DEFAULT_IMAGE };
}

export function resolveProject(sbxDockerfile: string | undefined, cwd: string = process.cwd()): ResolvedProject {
  const projectRoot = sbxProjectRoot(cwd);
  return { projectRoot, launchDir: cwd, sandboxName: sandboxNameFor(projectRoot), ...resolveDockerfile(projectRoot, sbxDockerfile) };
}
