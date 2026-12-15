import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sbxStateDir } from '../lifecycle/records.js';
import { ok } from '../lifecycle/stage-log.js';

// The host side of desktop notifications: a small HTTP server on the host's
// loopback that the sandbox's `http` hooks post to (see hooks.ts). It hands
// every payload to the user's sbxNotifyCommand on stdin and answers at once:
// a hook never waits on the desktop. It is replaced on every launch, so it
// always runs the current code and command.

export const RELAY_SERVICE = 'safe-agent-cli-notify-relay';

/** Carries sbxNotifyCommand to the detached relay process. */
export const NOTIFY_COMMAND_ENV = 'SAFE_AGENT_CLI_SBX_NOTIFY_COMMAND';

const ENTRYPOINT = fileURLToPath(new URL('../../commands/sbx-claude-code.ts', import.meta.url));

function relayPidPath(stateDir: string): string {
  return join(stateDir, 'notify-relay.pid');
}

function stamp(message: string): void {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

/** The relay's HTTP server: answers GET with who it is, and hands every POST body to `command` on stdin without waiting for it. */
export function createRelayServer(command: string, log: (message: string) => void): Server {
  return createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ service: RELAY_SERVICE, pid: process.pid }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(204).end();
      const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
      child.on('error', (e) => log(`sbxNotifyCommand could not run: ${e.message}`));
      child.on('close', (code) => {
        if (code !== 0) log(`sbxNotifyCommand exited with ${code}: ${stderr.trim()}`);
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(Buffer.concat(chunks));
    });
  });
}

/** The relay process itself: `sbx-claude-code __relay`, started detached by ensureNotifyRelay. */
export function runRelay(port: number, command: string, stateDir: string = sbxStateDir()): void {
  const server = createRelayServer(command, stamp);
  server.listen(port, '127.0.0.1', () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(relayPidPath(stateDir), `${process.pid}\n`);
    stamp(`relay ${process.pid} listening on 127.0.0.1:${port}, running: ${command}`);
  });
  const stop = () => {
    const pidPath = relayPidPath(stateDir);
    if (existsSync(pidPath) && readFileSync(pidPath, 'utf8').trim() === String(process.pid)) rmSync(pidPath, { force: true });
    server.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

type RelayProbe = { kind: 'none' } | { kind: 'ours'; pid: number } | { kind: 'foreign' };

/** Asks whatever listens on the relay port who it is; a refused connection means the port is free. */
export function probeRelay(port: number): Promise<RelayProbe> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, method: 'GET', path: '/', timeout: 1000 }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (chunk: string) => (body += chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body) as { service?: unknown; pid?: unknown };
          if (parsed.service === RELAY_SERVICE && typeof parsed.pid === 'number') {
            resolve({ kind: 'ours', pid: parsed.pid });
            return;
          }
        } catch {
          // Not JSON: someone else's server.
        }
        resolve({ kind: 'foreign' });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'ECONNREFUSED' ? { kind: 'none' } : { kind: 'foreign' }));
    req.end();
  });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

/**
 * Replaces our relay with a fresh one running `command`, or just stops it when
 * `command` is unset. Returns whether the sandbox should get notification
 * hooks. A foreign program on the port stops the launch.
 */
export async function ensureNotifyRelay(port: number, command: string | undefined, stateDir: string = sbxStateDir()): Promise<boolean> {
  let probe = await probeRelay(port);
  if (probe.kind === 'ours') {
    try {
      process.kill(probe.pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
    await waitFor(async () => (await probeRelay(port)).kind !== 'ours', 3000);
    probe = await probeRelay(port);
  }
  if (command === undefined) return false;
  if (probe.kind !== 'none') {
    throw new Error(`port ${port} (the notification relay's, derived from your uid) is in use by another program`);
  }

  mkdirSync(stateDir, { recursive: true });
  const logPath = join(stateDir, 'notify-relay.log');
  const logFd = openSync(logPath, 'a');
  try {
    spawn(process.execPath, [ENTRYPOINT, '__relay'], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env, [NOTIFY_COMMAND_ENV]: command },
    }).unref();
  } finally {
    closeSync(logFd);
  }
  if (!(await waitFor(async () => (await probeRelay(port)).kind === 'ours', 5000))) {
    throw new Error(`the notification relay did not start; see ${logPath}`);
  }
  ok(`notification relay on 127.0.0.1:${port} runs sbxNotifyCommand (log: ${logPath})`);
  return true;
}
