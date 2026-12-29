import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { realpathOrSelf } from './paths.js';
import { readJsonFile } from './state-files.js';

// Every running Claude Code session registers itself in
// ~/.claude/sessions/<pid>.json. The messaging hubs (src/sbx/messaging/,
// claude-generic) add an entry for each session in a sandbox, with the pid of
// a placeholder process and the session's own folder, which is the same path
// on the host. The format is an undocumented Claude Code internal: an entry
// that doesn't look as expected is ignored.

export interface ClaudeSession {
  /** The session's name, or its pid without one. */
  label: string;
  /** The folder it works in, with symlinks resolved. */
  cwd: string;
}

interface RegistryEntry {
  pid?: unknown;
  procStart?: unknown;
  pidDomain?: unknown;
  cwd?: unknown;
  name?: unknown;
}

/** This process's pid namespace as Claude Code writes it, or undefined where it can't be read. */
function ownPidDomain(): string | undefined {
  try {
    return `linux:${readFileSync('/etc/machine-id', 'utf8').trim()}:${readlinkSync('/proc/self/ns/pid')}`;
  } catch {
    return undefined;
  }
}

/** The start time of a process (field 22 of /proc/<pid>/stat), which tells a reused pid apart. */
function procStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

function isAlive(entry: RegistryEntry & { pid: number }, domain: string | undefined): boolean {
  // The pids of another namespace mean nothing here, so its sessions can't be told dead.
  if (domain !== undefined && typeof entry.pidDomain === 'string' && entry.pidDomain !== domain) return true;
  try {
    process.kill(entry.pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  const start = procStart(entry.pid);
  return start === undefined || typeof entry.procStart !== 'string' || entry.procStart === start;
}

/** The running Claude Code sessions on this machine and in the sandboxes a messaging hub connects. */
export function liveClaudeSessions(home: string = homedir()): ClaudeSession[] {
  const dir = join(home, '.claude', 'sessions');
  let files: string[];
  try {
    files = readdirSync(dir).filter((file) => file.endsWith('.json'));
  } catch {
    return [];
  }
  const domain = ownPidDomain();
  return files.sort().flatMap((file) => {
    const entry = readJsonFile<RegistryEntry | null>(join(dir, file));
    if (typeof entry?.pid !== 'number' || typeof entry.cwd !== 'string') return [];
    if (!isAlive({ ...entry, pid: entry.pid }, domain)) return [];
    const label = typeof entry.name === 'string' && entry.name !== '' ? `"${entry.name}"` : `pid ${entry.pid}`;
    return [{ label, cwd: realpathOrSelf(entry.cwd) }];
  });
}
