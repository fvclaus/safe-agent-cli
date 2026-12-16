import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { localIsoTimestamp, updatedToday } from '../../claude-update.js';
import { readJsonFile, writeJsonFile } from '../../state-files.js';
import { DEFAULT_DOCKERFILE, DEFAULT_IMAGE, type ResolvedProject } from './project.js';
import { readTemplateRecord, writeTemplateRecord } from './records.js';
import { requireOk, runCommand, runInherit } from './sbx-cli.js';
import { info, ok, skip, warn } from './stage-log.js';

function sha256(...parts: string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part).update('\0');
  return hash.digest('hex');
}

function formatBytes(bytes: number): string {
  const units = ['B', 'K', 'M', 'G', 'T'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)}${units[unit]}`;
}

/**
 * The external images a Dockerfile builds on: every `FROM` image except
 * earlier stages, `scratch`, our own `safe-agent-cli/` images (built here) and
 * references with build arguments, which cannot be resolved without them.
 */
export function baseImages(dockerfile: string): string[] {
  const stages = new Set<string>();
  const images: string[] = [];
  for (const line of dockerfile.split('\n')) {
    const match = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (!match?.[1]) continue;
    const image = match[1];
    const own = image.startsWith('safe-agent-cli/') || image.includes('$') || image.toLowerCase() === 'scratch';
    if (!stages.has(image.toLowerCase()) && !own && !images.includes(image)) images.push(image);
    if (match[2]) stages.add(match[2].toLowerCase());
  }
  return images;
}

/**
 * Pulls each base image at most once per local calendar day, recorded in
 * `base-images.json`, so an updated upstream image (a new sbx template, say)
 * reaches the next launch of the day. Returns the local image ids, which go
 * into the image hash: a new base rebuilds the image and makes the sandbox
 * stale. A failed pull is a warning; the local copy is used.
 */
async function refreshBaseImages(stateDir: string, images: readonly string[], now: Date): Promise<string[]> {
  const recordPath = join(stateDir, 'base-images.json');
  const pulled = readJsonFile<Record<string, string>>(recordPath) ?? {};
  const ids: string[] = [];
  for (const image of images) {
    if (updatedToday(pulled[image], now)) {
      skip(`docker pull ${image} (already pulled today)`);
    } else {
      info(`docker pull ${image}`);
      const pull = await runCommand(['docker', 'pull', '--quiet', image]);
      if (pull.exitCode === 0) {
        pulled[image] = localIsoTimestamp(now);
        writeJsonFile(recordPath, pulled);
      } else {
        warn(`docker pull ${image} failed, using the local copy: ${pull.stderr.trim()}`);
      }
    }
    const inspect = await runCommand(['docker', 'image', 'inspect', '--format', '{{.Id}}', image]);
    ids.push(inspect.exitCode === 0 ? inspect.stdout.trim() : `missing:${image}`);
  }
  return ids;
}

/** Whether sbx's template store lists `image`. A failed or empty listing counts as present: a wrong "missing" would re-export a multi-GB image on every launch. */
export async function templatePresent(image: string): Promise<boolean> {
  const result = await runCommand(['sbx', 'template', 'ls', '--json']);
  if (result.exitCode !== 0 || result.stdout.trim() === '') return true;
  return result.stdout.includes(image.split(':')[0] ?? image);
}

/**
 * Builds `image` from `dockerfile` and loads it into sbx's template store,
 * unless the recorded hash matches and sbx still has it. `hash` covers
 * everything the image depends on (for a tier built on the default image,
 * the default's hash too).
 */
async function ensureImage(
  stateDir: string,
  image: string,
  dockerfile: string,
  hash: string,
  present: Promise<boolean>,
): Promise<void> {
  if (readTemplateRecord(stateDir, image)?.dockerfileHash === hash && (await present)) {
    skip(`image ${image} is current (${dockerfile} and its base images unchanged)`);
    return;
  }
  info(`building ${image} from ${dockerfile}`);
  const build = runInherit(['docker', 'build', '-t', image, '-f', dockerfile, dirname(dockerfile)]);
  if (build !== 0) throw new Error(`docker build of ${image} failed with exit code ${build}`);

  const tarDir = mkdtempSync(join(tmpdir(), 'safe-agent-cli-image-'));
  const tarball = join(tarDir, 'image.tar');
  try {
    info(`exporting ${image} (docker save)`);
    const save = runInherit(['docker', 'save', image, '-o', tarball]);
    if (save !== 0) throw new Error(`docker save of ${image} failed with exit code ${save}`);
    info(`image size: ${formatBytes(statSync(tarball).size)}`);
    info(`loading ${image} into sbx (sbx template load)`);
    requireOk(await runCommand(['sbx', 'template', 'load', tarball]), 'sbx template load');
  } finally {
    rmSync(tarDir, { recursive: true, force: true });
  }
  writeTemplateRecord(stateDir, image, { dockerfileHash: hash });
  ok(`image ${image} built and loaded`);
}

/**
 * Makes sure the project's image is current in sbx and returns the hash the
 * sandbox record compares against. The default image is always built first,
 * since a project or user Dockerfile may start `FROM` it.
 */
export async function ensureTemplate(stateDir: string, project: ResolvedProject, now: Date = new Date()): Promise<string> {
  const defaultContent = readFileSync(DEFAULT_DOCKERFILE, 'utf8');
  const defaultHash = sha256(defaultContent, ...(await refreshBaseImages(stateDir, baseImages(defaultContent), now)));
  await ensureImage(stateDir, DEFAULT_IMAGE, DEFAULT_DOCKERFILE, defaultHash, templatePresent(DEFAULT_IMAGE));
  if (project.tier === 'default') return defaultHash;

  info(`using the ${project.tier} Dockerfile ${project.dockerfile}`);
  const content = readFileSync(project.dockerfile, 'utf8');
  const hash = sha256(content, defaultHash, ...(await refreshBaseImages(stateDir, baseImages(content), now)));
  await ensureImage(stateDir, project.image, project.dockerfile, hash, templatePresent(project.image));
  return hash;
}
