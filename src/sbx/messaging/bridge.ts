import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostPorts } from '../../host-ports.js';
import { sbxStateDir } from '../lifecycle/records.js';
import { requireOk, runCommand } from '../lifecycle/sbx-cli.js';
import { info, ok } from '../lifecycle/stage-log.js';
import { loadVoiceModule, unloadLeftoverVoiceModule, unloadVoiceModule } from '../voice.js';
import { messagingNode, type MsgNodeOptions, msgNodeSource } from './node.js';

// Claude Code sessions message each other (ListAgents / SendMessage) through
// one Unix socket per session. Each session registers itself in
// ~/.claude/sessions/<pid>.json (name, status, messagingSocketPath, and pid,
// procStart and pidDomain, which Claude checks against a live process);
// ListAgents lists those entries, SendMessage connects to the socket and writes
// one JSON line whose `from` names the sender's own socket as reply address.
// A sandbox is a microVM, so its sockets and the host's can't reach each other.
//
// The bridge gives every session a stand-in ("mirror") on every other side: a
// socket in that side's mirror directory plus a registry entry copied from the
// session's own, pointing at the stand-in and carrying the pid of a placeholder
// process. A connection to a stand-in is spliced to the real socket over TCP:
//
//   host     the hub (`sbx-claude-code __hub`, detached, one per account) owns
//            the host's stand-ins of every sandbox session and listens on
//            127.0.0.1:<hub port> (host-ports.ts), which sandboxes reach as
//            host.docker.internal (the network policy allows localhost).
//   sandbox  a spoke (the same code, run by the sandbox's Node) owns the
//            sandbox's stand-ins and connects to the hub. It listens on no
//            port, and nothing is published on the host.
//
// All traffic between two sides passes the hub, which rewrites reply addresses
// on the way: `uds:<a session's real path>` becomes the path of that session's
// stand-in on the receiving side, so an answer reaches the stand-in.
//
// Every connection to the hub starts with one line. `ATTACH <json>` is a
// spoke's link: it stays open (the spoke reconnects when it ends) and carries
// the hub's requests, one line each, answered by a line with the same id:
// `SYNC` every MSG_POLL_MS ("these are everyone else's sessions, tell me
// yours"), `OPEN` ("connect me to your session at this path"), `STATUS`, `LOG`.
// The spoke answers an OPEN with a second connection, `ACCEPT <json>`, followed
// by the session's bytes both ways. `CONNECT <json>` is a sandbox session's
// message to another side, followed by its bytes. `STATUS`, `LOG` (both for a
// sandbox's spoke with `{"location": <name>}`) and `SHUTDOWN` serve the launcher.
//
// There is no authentication: anything local and every sandbox can reach the
// hub, send to any session, attach under another sandbox's name (and so receive
// its messages) and shut the hub down.
//
// The registry format and the reply addresses are undocumented Claude Code
// internals.

const MSG_HUB_HOST_IN_SANDBOX = 'host.docker.internal';
const MSG_SERVICE = 'safe-agent-cli-messaging';
const MSG_POLL_MS = 3000;
/** How long a side keeps stand-ins it can no longer vouch for: a spoke without a SYNC from the hub, the hub for a sandbox that stopped answering. */
const MSG_STALE_MS = 15_000;
const MSG_HUB_IDLE_EXIT_MS = 10 * 60_000;
const MSG_SPOKE_SCRIPT = '/tmp/safe-agent-cli-msg-spoke.cjs';
const MSG_SPOKE_LOG = '/tmp/safe-agent-cli-msg-spoke.log';
const MSG_SPOKE_MIRRORS_FILE = '/tmp/safe-agent-cli-msg-mirrors.json';

/**
 * claude-generic's hub. It may run beside ours: both register stand-ins for
 * their sandboxes' sessions in Claude's session registry, and each skips only
 * its own (by their socket folder), so each mirrors the other's stand-ins into
 * its sandboxes like any host session and messages cross through both hubs.
 */
const CLAUDE_GENERIC_HUB_PORT = 8766;
const CLAUDE_GENERIC_SERVICE = 'da-sbx-messaging';

const SBX_CLAUDE_CODE_ENTRY = fileURLToPath(new URL('../../commands/sbx-claude-code.ts', import.meta.url));

function messagingDir(): string {
  return join(sbxStateDir(), 'messaging');
}

function hubLogPath(): string {
  return join(sbxStateDir(), 'messaging-hub.log');
}

function msgVersion(): string {
  return createHash('sha256').update(msgNodeSource()).digest('hex').slice(0, 12);
}

/** What a launch compares a running hub with: a hub also holds the voice module, so one with another microphone setting is replaced. */
function hubVersion(microphone: boolean): string {
  return `${msgVersion()}+${microphone ? 'microphone' : 'no-microphone'}`;
}

/** The argument that lets a hub share the microphone. */
const MICROPHONE_ARG = '--microphone';

/** The complete spoke program for one sandbox, run there as `node MSG_SPOKE_SCRIPT`. */
function spokeScript(sandboxName: string): string {
  const options: MsgNodeOptions = {
    role: 'spoke',
    service: MSG_SERVICE,
    version: msgVersion(),
    location: sandboxName,
    hubHost: MSG_HUB_HOST_IN_SANDBOX,
    hubPort: hostPorts().hub,
    mirrorDir: '',
    mirrorsFile: MSG_SPOKE_MIRRORS_FILE,
    pollMs: MSG_POLL_MS,
    staleMs: MSG_STALE_MS,
    idleExitMs: 0,
  };
  return `"use strict";\n// Cross-session messaging spoke for sandbox '${sandboxName}', generated by safe-agent-cli.\n\n${msgNodeSource()}\n\nmessagingNode(${JSON.stringify(options)});\n`;
}

type Probe = { kind: 'none' } | { kind: 'ours'; status: Record<string, unknown> } | { kind: 'foreign' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Sends `command` to whatever listens on 127.0.0.1:`port`. A refused or silently closed connection means nothing of `service` is there. */
function probe(port: number, command = 'STATUS', service = MSG_SERVICE): Promise<Probe> {
  return new Promise((resolve) => {
    const socket = netConnect({ host: '127.0.0.1', port });
    let data = '';
    socket.setEncoding('utf8');
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve({ kind: 'foreign' });
    });
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'ECONNREFUSED' ? { kind: 'none' } : { kind: 'foreign' }));
    socket.once('end', () => {
      let body: unknown = null;
      try {
        body = JSON.parse(data);
      } catch {
        // not one of ours
      }
      if (isPlainObject(body) && body['service'] === service) resolve({ kind: 'ours', status: body });
      else resolve(data === '' ? { kind: 'none' } : { kind: 'foreign' });
    });
    socket.once('connect', () => socket.write(`${command}\n`));
  });
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Whether claude-generic's messaging hub answers on its port. */
export async function detectClaudeGenericHub(): Promise<boolean> {
  return (await probe(CLAUDE_GENERIC_HUB_PORT, 'STATUS', CLAUDE_GENERIC_SERVICE)).kind === 'ours';
}

/** Keeps a running hub of this version and microphone setting (it serves every sandbox of the account); replaces any other; starts one when there is none. */
async function ensureHub(microphone: boolean): Promise<void> {
  const port = hostPorts().hub;
  let found = await probe(port);
  if (found.kind === 'ours' && found.status['version'] === hubVersion(microphone)) return;
  if (found.kind === 'ours') {
    info('replacing the messaging hub (other version or microphone setting)');
    await probe(port, 'SHUTDOWN');
    await waitFor(async () => (await probe(port)).kind === 'none', 3000);
    found = await probe(port);
  }
  if (found.kind !== 'none') {
    throw new Error(
      `port ${port} on 127.0.0.1 (this account's messaging hub port) is in use by another program. ` +
        'Stop that program and launch again.',
    );
  }

  mkdirSync(messagingDir(), { recursive: true });
  const logPath = hubLogPath();
  const logFd = openSync(logPath, 'a');
  try {
    const child = spawn(process.execPath, [SBX_CLAUDE_CODE_ENTRY, '__hub', ...(microphone ? [MICROPHONE_ARG] : [])], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }
  if (!(await waitFor(async () => (await probe(port)).kind === 'ours', 5000))) {
    throw new Error(`the messaging hub did not start on 127.0.0.1:${port}; see ${logPath}`);
  }
  ok(`messaging hub started on 127.0.0.1:${port} (log: ${logPath})`);
}

/** Whether the sandbox's spoke is connected to the hub and runs this version. The spoke itself answers, so a dead connection doesn't count. */
async function spokeIsCurrent(sandboxName: string): Promise<boolean> {
  const found = await probe(hostPorts().hub, `STATUS ${JSON.stringify({ location: sandboxName })}`);
  return found.kind === 'ours' && found.status['location'] === sandboxName && found.status['version'] === msgVersion();
}

/** Starts the sandbox's spoke unless one of this version is already connected to the hub. */
async function ensureSpoke(sandboxName: string): Promise<void> {
  if (await spokeIsCurrent(sandboxName)) {
    info('messaging spoke already runs in the sandbox');
    return;
  }

  const node = await runCommand(['sbx', 'exec', sandboxName, 'bash', '-c', 'command -v node']);
  if (node.exitCode !== 0) {
    throw new Error(
      `the sandbox has no 'node' to run the messaging spoke. ` +
        'Use an image that has Node.js (e.g. start your Dockerfile with `FROM safe-agent-cli/default:latest`).',
    );
  }

  const tmp = mkdtempSync(join(tmpdir(), 'safe-agent-cli-msg-'));
  try {
    const script = join(tmp, 'spoke.cjs');
    writeFileSync(script, spokeScript(sandboxName));
    requireOk(
      await runCommand(['sbx', 'cp', script, `${sandboxName}:${MSG_SPOKE_SCRIPT}`]),
      'copying the messaging spoke into the sandbox',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // `sbx exec` has no detached mode: `setsid -f` keeps the spoke running after the exec returns. The
  // pkill pattern is anchored so it can't match this bash, whose arguments contain the script path too.
  requireOk(
    await runCommand([
      'sbx', 'exec', sandboxName, 'bash', '-c',
      'pkill -f "^node $1" || true; setsid -f node "$1" >"$2" 2>&1 </dev/null',
      '_', MSG_SPOKE_SCRIPT, MSG_SPOKE_LOG,
    ]),
    'starting the messaging spoke',
  );

  if (!(await waitFor(() => spokeIsCurrent(sandboxName), 10_000))) {
    throw new Error(
      `the messaging spoke does not reach the hub at ${MSG_HUB_HOST_IN_SANDBOX}:${hostPorts().hub}. ` +
        `See the spoke log: sbx exec ${sandboxName} cat ${MSG_SPOKE_LOG}`,
    );
  }
  ok('messaging spoke connected to the hub');
}

/** Connects the sandbox's Claude sessions with the host's and every other sandbox's. Throws when that is impossible: messaging has no off switch. `microphone`: whether the hub shares it for voice. */
export async function ensureMessaging(sandboxName: string, microphone: boolean): Promise<void> {
  await ensureHub(microphone);
  await ensureSpoke(sandboxName);
  ok('cross-session messaging on: this sandbox, other sandboxes and host sessions can reach each other');
}

/** The hidden `__hub` subcommand: the hub process itself, which with `--microphone` also holds the voice module for as long as it runs. Logs plain timestamped lines (its stdout is the hub log). */
export async function runHub(args: readonly string[]): Promise<void> {
  const microphone = args.includes(MICROPHONE_ARG);
  const ports = hostPorts();
  const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
  mkdirSync(messagingDir(), { recursive: true });
  const voiceModule = microphone ? await loadVoiceModule(ports.voice, log) : null;
  if (!microphone) {
    await unloadLeftoverVoiceModule(ports.voice, log).catch((e: unknown) => log(e instanceof Error ? e.message : String(e)));
  }
  const options: MsgNodeOptions = {
    role: 'hub',
    service: MSG_SERVICE,
    version: hubVersion(microphone),
    location: 'host',
    hubHost: '127.0.0.1',
    hubPort: ports.hub,
    mirrorDir: '',
    mirrorsFile: join(messagingDir(), 'mirrors.json'),
    pollMs: MSG_POLL_MS,
    staleMs: MSG_STALE_MS,
    idleExitMs: MSG_HUB_IDLE_EXIT_MS,
  };
  messagingNode(options, {
    onExit: async () => {
      if (voiceModule === null) return;
      await unloadVoiceModule(voiceModule);
      log(`voice: unloaded module ${voiceModule}; the microphone is no longer shared`);
    },
  });
}
