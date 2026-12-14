import chalk from 'chalk';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

// Claude Code runs a bwrap from PATH only when it sits in a folder that only
// root can change, so the bwrap shim in this repo (src/bin/bwrap) is found only
// through `sandbox.bwrapPath`, a setting Claude Code honors from managed
// settings alone. On Linux those are /etc/claude-code/managed-settings.json and
// the *.json documents of the managed-settings.d folder next to it.
export const MANAGED_SETTINGS_DIR = '/etc/claude-code';
export const MANAGED_DROP_IN_NAME = 'safe-agent-cli.json';

export interface ManagedBwrapPath {
  /** The managed settings document that sets it. */
  file: string;
  /** The value of `sandbox.bwrapPath` in that document. */
  bwrapPath: string;
}

/** The managed settings documents: the main file, then the drop-ins in name order. */
export function managedSettingsFiles(dir: string = MANAGED_SETTINGS_DIR): string[] {
  const files: string[] = [];
  const main = join(dir, 'managed-settings.json');
  if (existsSync(main)) files.push(main);
  const dropIns = join(dir, 'managed-settings.d');
  if (existsSync(dropIns)) {
    for (const name of readdirSync(dropIns).filter((n) => n.endsWith('.json')).sort()) {
      files.push(join(dropIns, name));
    }
  }
  return files;
}

/**
 * Every `sandbox.bwrapPath` the managed settings documents set. A document that
 * cannot be read or parsed is reported through `onUnreadable` and skipped: it
 * may still hold the value Claude Code uses, which the caller cannot tell.
 */
export function readManagedBwrapPaths(
  files: readonly string[],
  onUnreadable: (file: string, reason: string) => void,
): ManagedBwrapPath[] {
  const found: ManagedBwrapPath[] = [];
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      onUnreadable(file, e instanceof Error ? e.message : String(e));
      continue;
    }
    const sandbox = (parsed as { sandbox?: unknown } | null)?.sandbox;
    const bwrapPath = (sandbox as { bwrapPath?: unknown } | null | undefined)?.bwrapPath;
    if (typeof bwrapPath === 'string') found.push({ file, bwrapPath });
  }
  return found;
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/**
 * Stops the launch unless the managed settings point `sandbox.bwrapPath` at
 * `shimPath`, and nowhere else: without it every sandboxed command runs under
 * the stock bwrap, with none of the shim's fixes. With several documents, all
 * of them must agree, so the check needs no knowledge of how Claude Code ranks
 * them.
 */
export function verifyManagedBwrapPathOrExit(
  shimPath: string,
  log: (msg: string) => void,
  dir: string = MANAGED_SETTINGS_DIR,
  exit: (code: number) => never = process.exit,
): void {
  const unreadable: string[] = [];
  const found = readManagedBwrapPaths(managedSettingsFiles(dir), (file, reason) => {
    unreadable.push(`${file}: ${reason}`);
  });
  const others = found.filter((f) => !samePath(f.bwrapPath, shimPath));

  if (found.length > 0 && others.length === 0 && unreadable.length === 0) {
    log(chalk.bold.green('OK:') + ` managed sandbox.bwrapPath runs the bwrap shim (${found[0]!.file})`);
    return;
  }

  const dropIn = join(dir, 'managed-settings.d', MANAGED_DROP_IN_NAME);
  const content = JSON.stringify({ sandbox: { bwrapPath: shimPath } });
  log(
    chalk.bold.red('ERROR:') +
      ` Claude Code would not run the bwrap shim ${shimPath}: it finds a bwrap shim only through` +
      ` sandbox.bwrapPath in the managed settings in ${dir}.`,
  );
  for (const f of others) log(`  - ${f.file} sets sandbox.bwrapPath to ${f.bwrapPath}`);
  for (const u of unreadable) log(`  - unreadable: ${u}`);
  if (found.length === 0 && unreadable.length === 0) log('  - no managed settings document sets sandbox.bwrapPath');
  log('Fix: write the setting into a managed drop-in (root-owned, like every managed settings file):');
  log(`  sudo install -d -m 0755 ${join(dir, 'managed-settings.d')}`);
  log(`  echo '${content}' | sudo tee ${dropIn} >/dev/null`);
  if (others.length > 0 || unreadable.length > 0) {
    log('and remove the sandbox.bwrapPath listed above, or fix the unreadable document.');
  }
  log('This applies to every Claude Code session on this machine; outside safe-agent-cli the shim passes bwrap\'s arguments through unchanged.');
  exit(1);
}
