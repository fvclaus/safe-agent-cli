import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Log } from '../launch-log.js';
import { stateDir } from '../state-files.js';
import { linuxBackend } from './backend.js';
import { createNotifier, type Notifier } from './notifier.js';

// The host side of desktop notifications: a small HTTP server on the host's
// loopback that Claude Code's `http` hooks post to (see hooks.ts), from sbx
// sandboxes and from sessions on the host alike. It answers at once and hands
// the payload to the notifier: a hook never waits on the desktop. One relay per
// account, on a port derived from the uid; every launch replaces it, so it
// always runs the current code and settings. Linux only.

export const RELAY_SERVICE = 'safe-agent-cli-notify-relay';

export const DEFAULT_NOTIFY_TIMEOUT_SECONDS = 30;

export interface RelayOptions {
  /** Seconds a notification stays on screen; 0 keeps it until the session moves on. */
  timeoutSeconds: number;
  /** Also log the raw payload of every request, message text included. */
  debug: boolean;
}

const RELAY_MAIN = fileURLToPath(new URL('./relay-main.ts', import.meta.url));

export function notifyStateDir(): string {
  return stateDir('notify');
}

/** The relay's options from the user settings; undefined when notifications are off. */
export function relayOptionsFrom(settings: {
  notifications: boolean;
  notifyTimeoutSeconds: number;
  notifyDebug: boolean;
}): RelayOptions | undefined {
  return settings.notifications ? { timeoutSeconds: settings.notifyTimeoutSeconds, debug: settings.notifyDebug } : undefined;
}

function relayPidPath(dir: string): string {
  return join(dir, 'notify-relay.pid');
}

/** The relay's HTTP server: answers GET with who it is, and queues every POSTed payload with the notifier without waiting for it. */
export function createRelayServer(notifier: Notifier, debug: boolean, log: (message: string) => void): Server {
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
      const text = Buffer.concat(chunks).toString('utf8');
      if (debug) log(`payload: ${text}`);
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        log(`bad request: body is not JSON (${text.length} bytes)`);
        res.writeHead(400).end();
        return;
      }
      res.writeHead(204).end();
      void notifier.handle(payload);
    });
  });
}

/** The relay process itself (relay-main.ts), started detached by ensureNotifyRelay. */
export function runRelay(port: number, options: RelayOptions, dir: string = notifyStateDir()): void {
  const log = (message: string) => process.stdout.write(`${new Date().toISOString()} ${message}\n`);
  const notifier = createNotifier(linuxBackend, join(dir, 'notify-active.json'), options.timeoutSeconds, log);
  const server = createRelayServer(notifier, options.debug, log);
  server.listen(port, '127.0.0.1', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(relayPidPath(dir), `${process.pid}\n`);
    notifier.rearm();
    log(`relay ${process.pid} listening on 127.0.0.1:${port} (timeout ${options.timeoutSeconds}s${options.debug ? ', debug' : ''})`);
  });
  const stop = () => {
    const pidPath = relayPidPath(dir);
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

function hasGdbus(): boolean {
  return spawnSync('sh', ['-c', 'command -v gdbus'], { stdio: 'ignore' }).status === 0;
}

/**
 * Replaces our relay with a fresh one, or only stops it when `options` is
 * undefined (notifications off), and reports whether Claude Code should get
 * the relay hooks. Anything that stops notifications (another OS, no gdbus, a
 * foreign program on the port, a relay that does not come up) is a warning and
 * the launch goes on without them.
 */
export async function ensureNotifyRelay(
  port: number,
  options: RelayOptions | undefined,
  log: Log,
  dir: string = notifyStateDir(),
): Promise<boolean> {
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
  if (options === undefined) {
    log('skip', 'desktop notifications (notifications is false)');
    return false;
  }
  if (process.platform !== 'linux') {
    log('warning', `desktop notifications are not supported on ${process.platform}; running without them`);
    return false;
  }
  if (!hasGdbus()) {
    log('warning', "desktop notifications are off: 'gdbus' not found (Debian/Ubuntu: libglib2.0-bin)");
    return false;
  }
  if (probe.kind !== 'none') {
    log('warning', `port ${port} (the notification relay's, derived from your uid) is in use by another program; running without desktop notifications`);
    return false;
  }

  mkdirSync(dir, { recursive: true });
  const logPath = join(dir, 'notify-relay.log');
  const logFd = openSync(logPath, 'w');
  try {
    spawn(process.execPath, [RELAY_MAIN, String(port), String(options.timeoutSeconds), options.debug ? 'debug' : 'quiet'], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    }).unref();
  } finally {
    closeSync(logFd);
  }
  if (!(await waitFor(async () => (await probeRelay(port)).kind === 'ours', 5000))) {
    log('warning', `the notification relay did not start (see ${logPath}); running without desktop notifications`);
    return false;
  }
  const timeout = options.timeoutSeconds > 0 ? `dismissed after ${options.timeoutSeconds}s` : 'kept until the session moves on';
  log('ok', `desktop notifications on (relay on 127.0.0.1:${port}, ${timeout}; log: ${logPath})`);
  return true;
}
