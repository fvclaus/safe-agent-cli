import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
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
  /** sbx works on a private clone of the repository instead of the mounted project — see ../clone-mode.ts. */
  clone: boolean;
  tier: DockerfileTier;
  dockerfile: string;
  image: string;
  /** Whether `image` is the default image or builds on it. */
  onDefaultImage: boolean;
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

/** Of a sandbox name, so that part of the folder name still fits in front of it. */
const MAX_NAME_LENGTH = 32;

/** Throws unless `name` (of --name) can end a sandbox name. */
export function assertSandboxSuffix(name: string): void {
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name) || name.length > MAX_NAME_LENGTH) {
    throw new Error(
      `--name takes up to ${MAX_NAME_LENGTH} characters of a-z, 0-9 and '-', without a '-' at either end (got '${name}')`,
    );
  }
}

/**
 * `claude-<folder>-<6 hex of the root path>`, with --name followed by `--<name>`: two projects with the same folder
 * name get different sandboxes, and the sandboxes of one project list together.
 */
export function sandboxNameFor(projectRoot: string, name?: string): string {
  const suffix = `-${shortHash(projectRoot, 6)}${name === undefined ? '' : `--${name}`}`;
  // sbx names are at most 63 characters.
  const room = 63 - 'claude-'.length - suffix.length;
  const folder = sanitizeName(basename(projectRoot)).slice(0, Math.min(48, room)).replace(/-+$/, '') || 'project';
  return `claude-${folder}${suffix}`;
}

/** Whether a stage of `dockerfile` (its text) starts from the default image. An ARG in the FROM line is not resolved. */
export function buildsOnDefaultImage(dockerfile: string): boolean {
  return /^[ \t]*FROM[ \t]+(?:--\S+[ \t]+)*safe-agent-cli\/default(?::latest)?(?=\s|$)/im.test(dockerfile);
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

export function resolveProject(
  sbxDockerfile: string | undefined,
  { sandboxName, clone }: Pick<ResolvedProject, 'sandboxName' | 'clone'>,
  cwd: string = process.cwd(),
): ResolvedProject {
  const projectRoot = sbxProjectRoot(cwd);
  const source = resolveDockerfile(projectRoot, sbxDockerfile);
  const onDefaultImage = source.tier === 'default' || buildsOnDefaultImage(readFileSync(source.dockerfile, 'utf8'));
  return { projectRoot, launchDir: cwd, sandboxName, clone, ...source, onDefaultImage };
}
