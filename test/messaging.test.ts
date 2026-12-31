import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { msgMirrorPath, msgNodeSource, msgRewriteAddresses, type MsgNodeOptions } from '../src/sbx/messaging/node.js';

// The hub runs under Bun and the spoke under Node, like in a launch.

const NODE_MODULE = join(import.meta.dir, '../src/sbx/messaging/node.ts');
const hasNode = Bun.which('node') !== null;
/** Claude Code's own sandbox blocks Unix sockets, which every session and stand-in is. */
const unixSockets =
  hasNode &&
  spawnSync('node', [
    '-e',
    'const p = require("node:path").join(require("node:os").tmpdir(), "msg-probe-" + process.pid + ".sock"); require("node:net").createServer().on("error", () => process.exit(1)).listen(p, function () { this.close(); process.exit(0); });',
  ]).status === 0;

test('two sandboxes\' sessions with the same pid get different stand-ins', () => {
  const standIn = (location: string) => msgMirrorPath('/tmp/m', { location, path: '/run/user/1000/cc-socks/412.sock' });
  expect(standIn('claude-a')).toBe('/tmp/m/claude-a-412.sock');
  expect(standIn('claude-b')).not.toBe(standIn('claude-a'));
});

test('a reply address is rewritten in the from field and inside the message text', () => {
  const line = (address: string) =>
    `${JSON.stringify({ content: `<cross-session-message from="uds:${address}">hi`, from: `uds:${address}` })}\n`;
  expect(msgRewriteAddresses(line('/run/1.sock'), [['/run/1.sock', '/tmp/m/a-1.sock']])).toBe(line('/tmp/m/a-1.sock'));
});

describe('hub and spokes', () => {
  const dirs: string[] = [];
  const children: Array<{ kill: () => void; exited: Promise<number> }> = [];
  const servers: Server[] = [];
  afterEach(async () => {
    for (const child of children) child.kill();
    await Promise.all(children.splice(0).map((child) => child.exited));
    for (const server of servers.splice(0)) server.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'msg-'));
    dirs.push(dir);
    return dir;
  }

  function freePort(): number {
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } });
    server.stop(true);
    return server.port;
  }

  /** Starts a node with its own session registry and stand-in directory. */
  async function startNode(role: 'hub' | 'spoke', hubPort: number, location = role === 'hub' ? 'host' : 'claude-test') {
    const dir = tempDir();
    const sessionsDir = join(dir, '.claude', 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const options: MsgNodeOptions = {
      role,
      service: 'test-messaging',
      version: 'test',
      location,
      hubHost: '127.0.0.1',
      hubPort,
      mirrorDir: join(dir, 'm'),
      mirrorsFile: join(dir, 'mirrors.json'),
      pollMs: 100,
      staleMs: 1000,
      idleExitMs: 60_000,
    };
    const script = join(dir, role === 'hub' ? 'hub.ts' : 'spoke.cjs');
    const source = role === 'hub' ? `import { messagingNode } from ${JSON.stringify(NODE_MODULE)};` : msgNodeSource();
    writeFileSync(script, `${source}\nmessagingNode(${JSON.stringify(options)});\n`);
    const child = Bun.spawn([role === 'hub' ? process.execPath : 'node', script], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: join(dir, '.claude') },
    });
    children.push(child);
    const reader = child.stdout.getReader();
    let output = '';
    while (!output.includes('stand-ins in')) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`${role} exited: ${output}${await new Response(child.stderr).text()}`);
      output += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    return { sessionsDir, mirrorDir: options.mirrorDir, child };
  }

  async function ask(port: number, line: string): Promise<Record<string, unknown>> {
    let text = '';
    const { promise: closed, resolve } = Promise.withResolvers<void>();
    const socket = await Bun.connect({
      hostname: '127.0.0.1',
      port,
      socket: { data: (_, data) => void (text += data.toString()), close: () => resolve() },
    });
    socket.write(`${line}\n`);
    await closed;
    return JSON.parse(text) as Record<string, unknown>;
  }

  async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
      if (Date.now() >= deadline) throw new Error(`not within ${timeoutMs} ms: ${condition}`);
      await Bun.sleep(25);
    }
  }

  test.skipIf(!hasNode)('a spoke connects to a hub that starts later, and again to its successor', async () => {
    const port = freePort();
    await startNode('spoke', port);
    for (let hubs = 0; hubs < 2; hubs++) {
      const { child } = await startNode('hub', port);
      await waitUntil(async () => (await ask(port, 'STATUS {"location":"claude-test"}'))['location'] === 'claude-test');
      child.kill();
      await child.exited;
    }
  });

  test('a sandbox that stops answering is disconnected and loses its sessions', async () => {
    const port = freePort();
    await startNode('hub', port);
    // Like the spoke of a paused sandbox: the connection stays open, but only the first request is answered.
    let requests = 0;
    const socket = await Bun.connect({
      hostname: '127.0.0.1',
      port,
      socket: {
        data(s, data) {
          if (requests++ > 0) return;
          const { id } = JSON.parse(data.toString().slice('SYNC '.length)) as { id: string };
          s.write(`${JSON.stringify({ id, sessions: [{ path: '/s/1.sock', info: { name: 'gone' } }] })}\n`);
        },
      },
    });
    socket.write(`ATTACH ${JSON.stringify({ location: 'claude-paused', version: 'test', mirrorDir: '/tmp/m' })}\n`);
    const state = async () => {
      const sandboxes = (await ask(port, 'STATUS'))['sandboxes'] as Record<string, { connected: boolean; sessions: unknown[] }>;
      const paused = sandboxes['claude-paused'];
      return `${paused?.connected} ${paused?.sessions.length}`;
    };
    await waitUntil(async () => (await state()) === 'true 1');
    await waitUntil(async () => (await state()) === 'false 0');
  });

  test('a spoke can not attach as the host', async () => {
    const port = freePort();
    await startNode('hub', port);
    const answer = await ask(port, 'ATTACH {"location":"host","version":"test","mirrorDir":"/tmp/m"}');
    expect(answer['error']).toBe('malformed ATTACH');
  });

  /** A Claude session: a socket that answers `<name>:<what it received>` once its client ends its side, and a registry entry. */
  async function startSession(sessionsDir: string, pid: number, name: string): Promise<{ path: string; received: string[] }> {
    const path = join(tempDir(), `${pid}.sock`);
    const received: string[] = [];
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      let text = '';
      socket.on('data', (chunk) => void (text += chunk.toString()));
      socket.on('end', () => {
        received.push(text);
        socket.end(`${name}:${text}`);
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    servers.push(server);
    writeFileSync(join(sessionsDir, `${pid}.json`), JSON.stringify({ pid, messagingSocketPath: path, name, status: 'idle' }));
    return { path, received };
  }

  /** Sends `text` to the socket at `path` like SendMessage: `close` writes and closes at once, `half-close` waits for the answer. */
  async function send(path: string, text: string, mode: 'close' | 'half-close'): Promise<string> {
    const script = `const [path, text, mode] = process.argv.slice(1);
      const c = require("node:net").connect({ path, allowHalfOpen: true });
      c.on("data", (d) => process.stdout.write(d));
      c.on("end", () => c.destroy());
      c.on("connect", () => mode === "close" ? (c.write(text), c.destroySoon()) : c.end(text));`;
    return new Response(Bun.spawn(['node', '-e', script, path, text, mode], { stdout: 'pipe' }).stdout).text();
  }

  const entryFor = (sessionsDir: string, socketPath: string) =>
    readdirSync(sessionsDir)
      .filter((file) => file.endsWith('.json'))
      .map((file) => JSON.parse(readFileSync(join(sessionsDir, file), 'utf8')) as Record<string, unknown>)
      .find((entry) => entry['messagingSocketPath'] === socketPath);

  test.skipIf(!unixSockets)(
    'sessions of the host and of two sandboxes find and reach each other',
    async () => {
      const port = freePort();
      const hub = await startNode('hub', port);
      const one = await startNode('spoke', port, 'claude-one');
      const two = await startNode('spoke', port, 'claude-two');
      const host = await startSession(hub.sessionsDir, 100, 'host-session');
      const sandbox = await startSession(one.sessionsDir, 200, 'sandbox-session');

      const onHost = msgMirrorPath(hub.mirrorDir, { location: 'claude-one', path: sandbox.path });
      const inOne = msgMirrorPath(one.mirrorDir, { location: 'host', path: host.path });
      const inTwo = msgMirrorPath(two.mirrorDir, { location: 'claude-one', path: sandbox.path });
      await waitUntil(() =>
        Boolean(entryFor(hub.sessionsDir, onHost) && entryFor(one.sessionsDir, inOne) && entryFor(two.sessionsDir, inTwo)),
      );
      expect(entryFor(hub.sessionsDir, onHost)).toMatchObject({ name: 'sandbox-session', status: 'idle' });

      expect(await send(onHost, 'ping', 'half-close')).toBe('sandbox-session:ping');
      expect(await send(inOne, 'pong', 'half-close')).toBe('host-session:pong');
      expect(await send(inTwo, 'across', 'half-close')).toBe('sandbox-session:across');

      // The reply address arrives as the sender's stand-in on the receiving side.
      const line = (from: string, text: string) => `${JSON.stringify({ from: `uds:${from}`, text })}\n`;
      await send(onHost, line(host.path, 'hi'), 'close');
      await waitUntil(() => sandbox.received.includes(line(inOne, 'hi')));
      await send(inOne, line(sandbox.path, 're'), 'close');
      await waitUntil(() => host.received.includes(line(onHost, 're')));

      // Without the hub, every stand-in and its entry disappears; the real sessions stay.
      hub.child.kill();
      await waitUntil(() => ![onHost, inOne, inTwo].some((path) => existsSync(path)));
      expect(entryFor(hub.sessionsDir, onHost)).toBeUndefined();
      expect(entryFor(one.sessionsDir, inOne)).toBeUndefined();
      expect(existsSync(host.path)).toBe(true);
    },
    15_000,
  );
});
