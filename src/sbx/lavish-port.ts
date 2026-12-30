import { randomInt } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { Log } from '../launch-log.js';
import { readJsonFile, sbxStateDir, writeJsonFile } from './lifecycle/records.js';
import { requireOk, runCommand, runOrThrow } from './lifecycle/sbx-cli.js';

// Lavish (lavish-axi) shows HTML pages an agent wrote through a small web
// server, which in a sandbox the host's browser cannot reach. Every sandbox
// therefore gets one port, published on the host's 127.0.0.1 under the same
// number, and Claude's environment tells Lavish to use it.
//
// The port is random, recorded per sandbox name and kept: links stay valid
// across launches and a recreated sandbox gets its port back. sbx itself keeps
// a stopped sandbox's published ports and binds them again when it starts; one
// it could not bind because another program took it is listed as inactive, and
// is replaced.

/** Above Linux's default ephemeral ports (32768-60999) and this tool's own (host-ports.ts, below 50000). */
export const LAVISH_PORT_MIN = 61000;
export const LAVISH_PORT_MAX = 61999;

const HOST = '127.0.0.1';
const MAX_ATTEMPTS = 5;

interface PublishedPort {
  host_ip: string;
  host_port: number;
  sandbox_port: number;
  /** Kept by sbx but not bound on the host. */
  inactive?: boolean;
}

function recordsDir(stateDir: string): string {
  return join(stateDir, 'lavish');
}

function recordPath(stateDir: string, sandboxName: string): string {
  return join(recordsDir(stateDir), `${sandboxName}.json`);
}

function inRange(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= LAVISH_PORT_MIN && port <= LAVISH_PORT_MAX;
}

function readRecordedPort(path: string): number | undefined {
  const port = readJsonFile<{ port?: unknown } | null>(path)?.port;
  return inRange(port) ? port : undefined;
}

/** The ports recorded for other sandboxes. A stopped one's port looks free but is bound again when it starts. */
function portsOfOtherSandboxes(stateDir: string, sandboxName: string): Set<number> {
  let files: string[];
  try {
    files = readdirSync(recordsDir(stateDir));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw e;
  }
  const ports = files
    .filter((file) => file.endsWith('.json') && file !== `${sandboxName}.json`)
    .map((file) => readRecordedPort(join(recordsDir(stateDir), file)));
  return new Set(ports.filter((port) => port !== undefined));
}

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, HOST, () => server.close(() => resolve(true)));
  });
}

async function pickPort(excluded: ReadonlySet<number>): Promise<number> {
  const size = LAVISH_PORT_MAX - LAVISH_PORT_MIN + 1;
  const start = randomInt(size);
  for (let i = 0; i < size; i++) {
    const port = LAVISH_PORT_MIN + ((start + i) % size);
    if (!excluded.has(port) && (await isFree(port))) return port;
  }
  throw new Error(`no free port for Lavish between ${LAVISH_PORT_MIN} and ${LAVISH_PORT_MAX}`);
}

/** The sandbox's ports this module published: same number on both sides, in the range. */
async function publishedLavishPorts(sandboxName: string): Promise<PublishedPort[]> {
  const stdout = await runOrThrow(['sbx', 'port', 'ls', sandboxName, '--json'], `listing the ports of sandbox ${sandboxName}`);
  let entries: unknown;
  try {
    entries = JSON.parse(stdout);
  } catch {
    throw new Error(`'sbx port ls ${sandboxName} --json' printed no JSON`);
  }
  // A sandbox without published ports may be listed as null.
  if (entries === null) return [];
  if (!Array.isArray(entries)) throw new Error(`'sbx port ls ${sandboxName} --json' printed no list`);
  return (entries as PublishedPort[]).filter(
    (entry) => entry.host_ip === HOST && entry.host_port === entry.sandbox_port && inRange(entry.host_port),
  );
}

function spec(port: number): string {
  return `${HOST}:${port}:${port}`;
}

async function ensurePublishedPort(sandboxName: string, stateDir: string, log: Log): Promise<number> {
  const record = recordPath(stateDir, sandboxName);
  const published = await publishedLavishPorts(sandboxName);
  const active = published.find((entry) => entry.inactive !== true);
  if (active !== undefined) {
    writeJsonFile(record, { port: active.host_port });
    return active.host_port;
  }

  const excluded = portsOfOtherSandboxes(stateDir, sandboxName);
  for (const { host_port: port } of published) {
    log('info', `port ${port} for Lavish is in use by another program; choosing another one`);
    requireOk(await runCommand(['sbx', 'port', 'unpublish', sandboxName, spec(port)]), `unpublishing port ${port}`);
    excluded.add(port);
  }

  const recorded = readRecordedPort(record);
  let port = recorded !== undefined && !excluded.has(recorded) && (await isFree(recorded)) ? recorded : await pickPort(excluded);
  for (let attempt = 1; ; attempt++) {
    const result = await runCommand(['sbx', 'port', 'publish', sandboxName, spec(port)]);
    if (result.exitCode === 0) break;
    // Taken since the check: another launch may have picked the same port. Any other failure is final.
    if (attempt === MAX_ATTEMPTS || (await isFree(port))) requireOk(result, `publishing port ${port} for Lavish`);
    excluded.add(port);
    port = await pickPort(excluded);
  }
  writeJsonFile(record, { port });
  return port;
}

/** An IPv4 address as the number `/proc/net/route` prints in hex: the first byte is the lowest. */
function routeNumber(address: string): number {
  return address.split('.').reduceRight((value, byte) => value * 256 + Number(byte), 0);
}

/**
 * The address of the interface with the default route, from `/proc/net/route` and `/proc/net/fib_trie`: the local
 * address inside a network that interface reaches directly. Undefined when there is none.
 */
export function defaultRouteAddress(proc: string): string | undefined {
  const routes = proc.split('\n').flatMap((line) => {
    const [iface, destination, gateway, , , , , mask] = line.split('\t').map((field) => field.trim());
    if (iface === undefined || destination === undefined || gateway === undefined || mask === undefined) return [];
    if (![destination, gateway, mask].every((field) => /^[0-9A-F]{8}$/.test(field))) return [];
    return [{ iface, destination: parseInt(destination, 16), gateway: parseInt(gateway, 16), mask: parseInt(mask, 16) }];
  });
  const iface = routes.find((route) => route.destination === 0 && route.mask === 0)?.iface;
  const networks = routes.filter((route) => route.iface === iface && route.gateway === 0 && route.mask !== 0);
  const local = [...proc.matchAll(/\|-- ([\d.]+)\n\s+\/32 host LOCAL/g)].map((match) => match[1]!);
  return local.find((address) =>
    networks.some(({ destination, mask }) => ((routeNumber(address) & mask) >>> 0) === destination),
  );
}

interface SandboxNetwork {
  /** The sandbox's own address, where a published port arrives. */
  address: string;
  /** Its NO_PROXY, empty when unset. */
  noProxy: string;
}

/** Prints NO_PROXY on the first line, then the two /proc files; images may lack `ip` and `hostname`. */
const NETWORK_SCRIPT = 'printf "%s\\n" "${no_proxy:-$NO_PROXY}"; cat /proc/net/route /proc/net/fib_trie';

async function sandboxNetwork(sandboxName: string): Promise<SandboxNetwork> {
  const what = `reading the network settings of sandbox ${sandboxName}`;
  const stdout = await runOrThrow(['sbx', 'exec', sandboxName, 'sh', '-c', NETWORK_SCRIPT], what);
  const [noProxy = '', ...proc] = stdout.split('\n');
  const address = defaultRouteAddress(proc.join('\n'));
  if (address === undefined) throw new Error(`${what} failed: /proc/net names no address on its default route`);
  return { address, noProxy: noProxy.trim() };
}

/** What makes Lavish listen on `port` at the sandbox's address and print links the host's browser can open. */
export function lavishEnv(port: number, { address, noProxy }: SandboxNetwork): Record<string, string> {
  // Lavish's CLI reaches its server at LAVISH_AXI_HOST, which the sandbox's HTTP proxy would refuse.
  const noProxyWithAddress = [...noProxy.split(',').map((host) => host.trim()).filter((host) => host !== '' && host !== address), address].join(',');
  return {
    LAVISH_AXI_PORT: String(port),
    // Lavish listens on loopback only by default and treats 0.0.0.0 as loopback; a published port does not arrive there.
    LAVISH_AXI_HOST: address,
    LAVISH_AXI_PUBLIC_URL: `http://${HOST}:${port}`,
    LAVISH_AXI_NO_OPEN: '1',
    NO_PROXY: noProxyWithAddress,
    no_proxy: noProxyWithAddress,
  };
}

/** Publishes the running sandbox's Lavish port unless it is already, and returns the environment for its Claude. Throws when that fails. */
export async function ensureLavishPort(sandboxName: string, log: Log, stateDir: string = sbxStateDir()): Promise<Record<string, string>> {
  const [port, network] = await Promise.all([ensurePublishedPort(sandboxName, stateDir, log), sandboxNetwork(sandboxName)]);
  log('ok', `Lavish pages open on http://${HOST}:${port}`);
  return lavishEnv(port, network);
}
