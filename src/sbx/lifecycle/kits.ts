import { ErrorWithFixCommands } from '../../launch-log.js';
import { requireOk, runCommand } from '../../run-command.js';

// sbx adds kits at create time only, so a kit added to KITS reaches an
// existing sandbox only through a recreate: the lifecycle offers one when the
// sandbox lacks any of them.

export interface Kit {
  /** The reference `sbx create --kit` takes. Pinned, since `latest` can move to a release that needs a newer sbx. */
  ref: string;
  /** What the kit gives the sandbox, completing "it was created without <ref>, which …". */
  purpose: string;
}

/** Every kit a sandbox is created with. `sbx/git-identity` copies the host's git user.name and user.email into the sandbox's global git config, once, at creation. */
export const KITS: readonly Kit[] = [
  { ref: 'sbx/git-identity:1.0.0', purpose: 'makes you the author of commits made in it' },
];

export function kitFlags(): string[] {
  return KITS.flatMap((kit) => ['--kit', kit.ref]);
}

/** A kit reference without registry, tag or digest, so that any version of a kit matches. */
function kitName(ref: string): string {
  return ref.replace(/^docker\.io\//, '').split(/[:@]/)[0] ?? ref;
}

/** The kits a sandbox with `existing` kits lacks. Any version counts as present: a newer release alone is no reason to wipe a sandbox. */
export function missingKits(existing: readonly string[]): Kit[] {
  const have = new Set(existing.map(kitName));
  return KITS.filter((kit) => !have.has(kitName(kit.ref)));
}

export interface ExistingSandbox {
  kits: string[];
  /** Whether it holds a clone of the repository (`sbx create --clone`) instead of mounting it. */
  clone: boolean;
}

/** Reads the output of `sbx inspect --json`; undefined when it lists no kits. */
export function parseInspect(inspectJson: string): ExistingSandbox | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(inspectJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { kits, source_repo_dir: sourceRepo } = parsed as { kits?: unknown; source_repo_dir?: unknown };
  if (!Array.isArray(kits) || !kits.every((kit) => typeof kit === 'string')) return undefined;
  return { kits, clone: typeof sourceRepo === 'string' && sourceRepo !== '' };
}

/** What the existing sandbox was created with. Throws when sbx doesn't list its kits: taking them for missing would offer a recreate that wipes the sandbox for nothing. */
export async function inspectSandbox(sandboxName: string): Promise<ExistingSandbox> {
  const result = await runCommand(['sbx', 'inspect', sandboxName, '--json']);
  requireOk(result, `sbx inspect ${sandboxName}`);
  const existing = parseInspect(result.stdout);
  if (existing === undefined) {
    throw new Error(
      `'sbx inspect ${sandboxName} --json' lists no kits, so it is unknown which ones the sandbox has. ` +
        `Update sbx, or remove the sandbox with 'sbx rm ${sandboxName}' so that the next launch creates it afresh.`,
    );
  }
  return existing;
}

/** Stops the launch when the host has no global git name or email: the git-identity kit makes `sbx create` fail then. Called before an outdated sandbox is removed, which would otherwise be gone without a replacement. */
export async function requireHostGitIdentity(): Promise<void> {
  const isSet = async (key: string) =>
    (await runCommand(['git', 'config', '--global', '--includes', '--get', key])).stdout.trim() !== '';
  const [name, email] = await Promise.all([isSet('user.name'), isSet('user.email')]);
  const fixes = [
    ...(name ? [] : ['git config --global user.name "Your Name"']),
    ...(email ? [] : ['git config --global user.email "you@example.com"']),
  ];
  if (fixes.length > 0) {
    throw new ErrorWithFixCommands("a sandbox gets your git name and email, but they aren't both set globally; set them first:", fixes);
  }
}
