import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Log } from './launch-log.js';
import { shellQuote } from './shell-quote.js';

// Claude Code runs the first `bwrap` on PATH that only root can change: the file
// and every folder up to `/` must be owned by root and writable by nobody else
// (a `bwrap` elsewhere on PATH is skipped). The bwrap shim in this repo
// (src/bin/bwrap) is the user's, so it is reached through a root-owned stub that
// execs it. Each checkout has its own stub folder below BWRAP_STUB_ROOT, and the
// Claude adapter puts that folder first on PATH for the sessions it launches
// only: no other session, of this user or another, runs the stub.
export const BWRAP_STUB_ROOT = '/opt/safe-agent-cli';

// A managed `sandbox.bwrapPath` takes precedence over the PATH lookup, so with one
// set Claude Code never runs the stub. On Linux the managed settings are
// /etc/claude-code/managed-settings.json and the *.json documents of the
// managed-settings.d folder next to it.
export const MANAGED_SETTINGS_DIR = '/etc/claude-code';

// safe-agent-cli's own managed drop-in that points `sandbox.bwrapPath` at a shim,
// the setup the stub replaces. The launch removes it.
export const OWN_DROP_IN_NAME = 'safe-agent-cli.json';

/** What the root-only check needs to know about one path; undefined when it does not exist. */
export interface PathInfo {
  uid: number;
  /** Permission bits. */
  mode: number;
  symlink: boolean;
  file: boolean;
}

export function inspectPath(path: string): PathInfo | undefined {
  try {
    const s = lstatSync(path);
    return { uid: s.uid, mode: s.mode & 0o7777, symlink: s.isSymbolicLink(), file: s.isFile() };
  } catch {
    return undefined;
  }
}

/** The stub folder of the checkout whose shim is `shimRealPath`, named after the checkout's path. */
export function bwrapStubDir(shimRealPath: string, root: string = BWRAP_STUB_ROOT): string {
  const checkout = dirname(dirname(dirname(shimRealPath)));
  return join(root, checkout.replace(/^\/+/, '').replace(/[^A-Za-z0-9._-]+/g, '-'));
}

/** The stub's exact content: a script that execs the shim with the same arguments. */
export function bwrapStubContent(shimRealPath: string): string {
  return [
    '#!/bin/sh',
    '# safe-agent-cli: Claude Code runs this root-owned bwrap stub from PATH; it runs the bwrap shim of one checkout.',
    `exec ${shellQuote(shimRealPath)} "$@"`,
    '',
  ].join('\n');
}

/** `path` and each folder above it, up to `/`. */
function withAncestors(path: string): string[] {
  const chain = [path];
  for (let p = path; p !== dirname(p); ) {
    p = dirname(p);
    chain.push(p);
  }
  return chain;
}

/**
 * Why the folders holding `dir` are not root-only, in the sense Claude Code's PATH
 * lookup uses: every folder up to `/`, along the path as written and along its
 * real path, must be owned by root and writable by neither group nor others. A
 * symlink on the written path is not judged itself: the folder holding it is.
 */
export function rootOnlyFolderProblems(dir: string, inspect: (path: string) => PathInfo | undefined = inspectPath): string[] {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return [`${dir} does not exist`];
  }
  const problems: string[] = [];
  for (const p of new Set([...withAncestors(dir), ...withAncestors(real)])) {
    const info = inspect(p);
    if (info === undefined) problems.push(`${p} does not exist`);
    else if (info.symlink) continue;
    else if (info.uid !== 0) problems.push(`${p} is owned by uid ${info.uid}, not root`);
    else if ((info.mode & 0o022) !== 0) problems.push(`${p} is writable by group or others (mode ${info.mode.toString(8)})`);
  }
  return problems;
}

/** Why the stub file is not the root-only, runnable script with the expected content. */
export function bwrapStubProblems(
  stub: string,
  expected: string,
  inspect: (path: string) => PathInfo | undefined = inspectPath,
): string[] {
  const info = inspect(stub);
  if (info === undefined) return [`${stub} does not exist`];
  if (info.symlink || !info.file) return [`${stub} is not a regular file`];
  const problems: string[] = [];
  if (info.uid !== 0) problems.push(`${stub} is owned by uid ${info.uid}, not root`);
  if ((info.mode & 0o022) !== 0) problems.push(`${stub} is writable by group or others (mode ${info.mode.toString(8)})`);
  if ((info.mode & 0o005) !== 0o005) problems.push(`${stub} is not readable and runnable by others (mode ${info.mode.toString(8)})`);
  let content: string | undefined;
  try {
    content = readFileSync(stub, 'utf8');
  } catch (e) {
    problems.push(`${stub} cannot be read: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (content !== undefined && content !== expected) problems.push(`${stub} does not exec this checkout's shim`);
  return [...problems, ...rootOnlyFolderProblems(dirname(stub), inspect)];
}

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
 * may still hold a value Claude Code uses, which the caller cannot tell.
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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * True for safe-agent-cli's own drop-in (OWN_DROP_IN_NAME in managed-settings.d)
 * when it holds `sandbox.bwrapPath` and nothing else, so removing it drops no
 * other setting. Any other document is left to whoever wrote it.
 */
export function isOwnBwrapPathDropIn(file: string): boolean {
  if (basename(file) !== OWN_DROP_IN_NAME || basename(dirname(file)) !== 'managed-settings.d') return false;
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  return (
    isPlainObject(doc) &&
    Object.keys(doc).join() === 'sandbox' &&
    isPlainObject(doc['sandbox']) &&
    Object.keys(doc['sandbox']).join() === 'bwrapPath' &&
    typeof doc['sandbox']['bwrapPath'] === 'string'
  );
}

/** Deletes a root-owned file through sudo, which may ask for a password on the terminal. */
export function removeAsRoot(file: string): boolean {
  return spawnSync('sudo', ['rm', '--', file], { stdio: 'inherit' }).status === 0;
}

export interface VerifyBwrapStubOptions {
  root?: string;
  managedDir?: string;
  inspect?: (path: string) => PathInfo | undefined;
  /** Whether a terminal is attached, for sudo's password prompt. */
  isInteractive?: boolean;
  removeAsRoot?: (file: string) => boolean;
  exit?: (code: number) => never;
}

/**
 * Stops the launch unless Claude Code would run `shimPath` through this
 * checkout's stub: the stub must be root-only with the expected content, and no
 * managed settings document may set `sandbox.bwrapPath`, which would take
 * precedence. Without it every sandboxed command runs under the stock bwrap,
 * with none of the shim's fixes. safe-agent-cli's own drop-in that sets it is
 * removed first, through sudo, when a terminal is attached. Returns the stub folder, for PATH.
 */
export function verifyBwrapStubOrExit(
  shimPath: string,
  log: Log,
  options: VerifyBwrapStubOptions = {},
): string {
  const {
    root = BWRAP_STUB_ROOT,
    managedDir = MANAGED_SETTINGS_DIR,
    inspect = inspectPath,
    isInteractive = Boolean(process.stdin.isTTY),
    removeAsRoot: remove = removeAsRoot,
    exit = process.exit,
  } = options;
  const shim = realpathSync(shimPath);
  const stubDir = bwrapStubDir(shim, root);
  const stub = join(stubDir, 'bwrap');
  const content = bwrapStubContent(shim);

  const ownDropIns = isInteractive ? managedSettingsFiles(managedDir).filter(isOwnBwrapPathDropIn) : [];
  for (const file of ownDropIns) {
    log(
      'info', `removing ${file}: the root-owned bwrap stub replaces its sandbox.bwrapPath, which applies to every` +
        ' Claude Code session on this machine (sudo may ask for your password)',
    );
    if (remove(file)) log('ok', `removed ${file}`);
  }

  const stubProblems = bwrapStubProblems(stub, content, inspect);
  const unreadable: string[] = [];
  const managed = readManagedBwrapPaths(managedSettingsFiles(managedDir), (file, reason) => {
    unreadable.push(`${file}: ${reason}`);
  });

  if (stubProblems.length === 0 && managed.length === 0 && unreadable.length === 0) {
    log('ok', `Claude Code runs the bwrap shim through the root-owned stub ${stub}`);
    return stubDir;
  }

  log('error', `Claude Code would not run the bwrap shim ${shim}:`);
  for (const p of stubProblems) log('error', `  - ${p}`);
  for (const m of managed) {
    log('error', `  - ${m.file} sets sandbox.bwrapPath to ${m.bwrapPath}, which Claude Code runs in place of any bwrap on PATH`);
  }
  for (const u of unreadable) log('error', `  - managed settings unreadable, may set sandbox.bwrapPath: ${u}`);
  if (stubProblems.length > 0) {
    log('error', 'Fix: install the stub as root (it execs the shim; only safe-agent-cli\'s sessions have its folder on PATH):');
    log('error', `sudo install -d -o root -g root -m 0755 ${shellQuote(root)} ${shellQuote(stubDir)}`, { command: true });
    const contentArgs = content.trimEnd().split('\n').map(shellQuote).join(' ');
    log('error', `printf '%s\\n' ${contentArgs} | sudo tee ${shellQuote(stub)} >/dev/null`, { command: true });
    log('error', `sudo chmod 0755 ${shellQuote(stub)}`, { command: true });
  }
  for (const m of managed.filter((m) => isOwnBwrapPathDropIn(m.file))) log('error', `sudo rm ${shellQuote(m.file)}`, { command: true });
  if (managed.some((m) => !isOwnBwrapPathDropIn(m.file))) {
    log('error', 'Remove sandbox.bwrapPath from the other managed settings listed above.');
  }
  if (unreadable.length > 0) log('error', 'Fix the unreadable managed settings listed above.');
  return exit(1);
}
