import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_DOCKERFILE, DEFAULT_IMAGE, type ResolvedProject } from './project.js';
import { readTemplateRecord, writeTemplateRecord } from './records.js';
import { requireOk, runCommand, runInherit } from './sbx-cli.js';
import { info, ok, progress, skip } from './stage-log.js';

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
    skip(`image ${image} is current (${dockerfile} unchanged)`);
    return;
  }
  progress(`building ${image} from ${dockerfile}`);
  const build = runInherit(['docker', 'build', '-t', image, '-f', dockerfile, dirname(dockerfile)]);
  if (build !== 0) throw new Error(`docker build of ${image} failed with exit code ${build}`);

  const tarDir = mkdtempSync(join(tmpdir(), 'safe-agent-cli-image-'));
  const tarball = join(tarDir, 'image.tar');
  try {
    progress(`exporting ${image} (docker save)`);
    const save = runInherit(['docker', 'save', image, '-o', tarball]);
    if (save !== 0) throw new Error(`docker save of ${image} failed with exit code ${save}`);
    info(`image size: ${formatBytes(statSync(tarball).size)}`);
    progress(`loading ${image} into sbx (sbx template load)`);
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
export async function ensureTemplate(stateDir: string, project: ResolvedProject): Promise<string> {
  const defaultHash = sha256(readFileSync(DEFAULT_DOCKERFILE, 'utf8'));
  await ensureImage(stateDir, DEFAULT_IMAGE, DEFAULT_DOCKERFILE, defaultHash, templatePresent(DEFAULT_IMAGE));
  if (project.tier === 'default') return defaultHash;

  info(`using the ${project.tier} Dockerfile ${project.dockerfile}`);
  const hash = sha256(readFileSync(project.dockerfile, 'utf8'), defaultHash);
  await ensureImage(stateDir, project.image, project.dockerfile, hash, templatePresent(project.image));
  return hash;
}
