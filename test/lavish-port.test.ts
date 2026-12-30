import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandboxSetup, type SandboxSetupContext } from '../src/sbx/da-sbx-extension.js';
import { defaultRouteAddress, ensureLavishPort, lavishEnv, LAVISH_PORT_MAX, LAVISH_PORT_MIN } from '../src/sbx/lavish-port.js';

/** `/proc/net/route` and `/proc/net/fib_trie` of a sandbox that runs Docker, shortened. */
const PROC_NET = `Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT
docker0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0
eth0\t00000000\t020011AC\t0003\t0\t0\t0\t00000000\t0\t0\t0
eth0\t020011AC\t00000000\t0001\t0\t0\t0\tFEFFFFFF\t0\t0\t0
Main:
           |-- 127.0.0.1
              /32 host LOCAL
              |-- 172.18.0.1
                 /32 host LOCAL
           |-- 172.17.0.3
              /32 host LOCAL
`;

let dir: string;
let stateDir: string;
let lines: string[];
const servers: Server[] = [];
const savedEnv = { PATH: process.env['PATH'], HOME: process.env['HOME'], XDG_STATE_HOME: process.env['XDG_STATE_HOME'] };

const log = (level: string, msg: string) => lines.push(`${level} ${msg}`);

/** A fake `sbx` on PATH: `port ls` prints the file `ports`, the network script the file `net`, `port publish` fails while `fail` exists. */
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lavish-port-test-'));
  stateDir = join(dir, 'state');
  lines = [];
  writeFileSync(join(dir, 'net'), `localhost,127.0.0.1\n${PROC_NET}`);
  writeFileSync(join(dir, 'ports'), '[]');
  writeFileSync(join(dir, 'calls'), '');
  writeFileSync(
    join(dir, 'sbx'),
    `#!/bin/sh
echo "$*" >> '${dir}/calls'
case "$*" in
  "port ls "*) cat '${dir}/ports';;
  *"cat /proc/net/route /proc/net/fib_trie"*) cat '${dir}/net';;
  "port publish "*) if [ -e '${dir}/fail' ]; then echo "publish refused" >&2; exit 1; fi;;
esac
`,
  );
  chmodSync(join(dir, 'sbx'), 0o755);
  process.env['PATH'] = `${dir}:${savedEnv.PATH}`;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  rmSync(dir, { recursive: true, force: true });
});

function calls(verb: string): string[] {
  return readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter((line) => line.startsWith(verb));
}

function record(sandbox: string, port: number): void {
  mkdirSync(join(stateDir, 'lavish'), { recursive: true });
  writeFileSync(join(stateDir, 'lavish', `${sandbox}.json`), JSON.stringify({ port }));
}

function recorded(sandbox: string): unknown {
  return JSON.parse(readFileSync(join(stateDir, 'lavish', `${sandbox}.json`), 'utf8'));
}

function listed(port: number, extra: object = {}): object {
  return { host_ip: '127.0.0.1', host_port: port, sandbox_port: port, protocol: 'tcp4', ...extra };
}

function setPorts(...ports: object[]): void {
  writeFileSync(join(dir, 'ports'), JSON.stringify(ports));
}

/** Listens on a port of the range that is free on this machine and returns it. */
async function occupyPort(): Promise<number> {
  for (let port = LAVISH_PORT_MIN; port <= LAVISH_PORT_MAX; port++) {
    const server = createServer();
    const listening = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (listening) {
      servers.push(server);
      return port;
    }
  }
  throw new Error('no free port');
}

/** A port of the range nothing listens on. */
async function freePort(): Promise<number> {
  const port = await occupyPort();
  await new Promise((resolve) => servers.pop()!.close(resolve));
  return port;
}

describe('defaultRouteAddress', () => {
  test("is the default route's interface's, not loopback's or the Docker bridge's", () => {
    expect(defaultRouteAddress(PROC_NET)).toBe('172.17.0.3');
  });

  test('is undefined without a default route', () => {
    expect(defaultRouteAddress(PROC_NET.replace(/^eth0\t00000000.*\n/m, ''))).toBeUndefined();
  });
});

test("a sandbox without NO_PROXY gets one naming just its own address", () => {
  expect(lavishEnv(61234, { address: '172.17.0.3', noProxy: '' })['NO_PROXY']).toBe('172.17.0.3');
});

describe('ensureLavishPort', () => {
  test('publishes a port of the range under the same number, records it and returns the environment', async () => {
    const env = await ensureLavishPort('sb', log, stateDir);
    const port = Number(env['LAVISH_AXI_PORT']);
    expect(port).toBeGreaterThanOrEqual(LAVISH_PORT_MIN);
    expect(port).toBeLessThanOrEqual(LAVISH_PORT_MAX);
    expect(env).toEqual({
      LAVISH_AXI_PORT: String(port),
      LAVISH_AXI_HOST: '172.17.0.3',
      LAVISH_AXI_PUBLIC_URL: `http://127.0.0.1:${port}`,
      LAVISH_AXI_NO_OPEN: '1',
      NO_PROXY: 'localhost,127.0.0.1,172.17.0.3',
      no_proxy: 'localhost,127.0.0.1,172.17.0.3',
    });
    expect(calls('port publish')).toEqual([`port publish sb 127.0.0.1:${port}:${port}`]);
    expect(recorded('sb')).toEqual({ port });
    expect(lines).toEqual([`ok Lavish pages open on http://127.0.0.1:${port}`]);
  });

  test('keeps a port that is already published', async () => {
    setPorts(listed(35825, { sandbox_port: 8767 }), listed(61234));
    expect((await ensureLavishPort('sb', log, stateDir))['LAVISH_AXI_PORT']).toBe('61234');
    expect(calls('port publish')).toEqual([]);
    expect(recorded('sb')).toEqual({ port: 61234 });
  });

  test("ignores ports it did not publish, such as Lavish's default one", async () => {
    setPorts(listed(4387), listed(61234, { sandbox_port: 80 }));
    await ensureLavishPort('sb', log, stateDir);
    expect(calls('port publish')).toHaveLength(1);
    expect(calls('port unpublish')).toEqual([]);
  });

  test('a recreated sandbox gets its recorded port back', async () => {
    const port = await freePort();
    record('sb', port);
    await ensureLavishPort('sb', log, stateDir);
    expect(calls('port publish')).toEqual([`port publish sb 127.0.0.1:${port}:${port}`]);
  });

  test('replaces a published port sbx could not bind', async () => {
    const port = await occupyPort();
    record('sb', port);
    setPorts(listed(port, { inactive: true }));
    const env = await ensureLavishPort('sb', log, stateDir);
    expect(calls('port unpublish')).toEqual([`port unpublish sb 127.0.0.1:${port}:${port}`]);
    expect(env['LAVISH_AXI_PORT']).not.toBe(String(port));
    expect(recorded('sb')).toEqual({ port: Number(env['LAVISH_AXI_PORT']) });
  });

  test('never picks a port recorded for another sandbox, stopped or not', async () => {
    const free = await freePort();
    for (let port = LAVISH_PORT_MIN; port <= LAVISH_PORT_MAX; port++) if (port !== free) record(`other-${port}`, port);
    expect((await ensureLavishPort('sb', log, stateDir))['LAVISH_AXI_PORT']).toBe(String(free));
    await expect(ensureLavishPort('sb2', log, stateDir)).rejects.toThrow('no free port for Lavish');
  });

  test('a failed publish throws with the reason and records nothing', async () => {
    writeFileSync(join(dir, 'fail'), '');
    await expect(ensureLavishPort('sb', log, stateDir)).rejects.toThrow('publish refused');
    expect(calls('port publish')).toHaveLength(1);
    expect(existsSync(join(stateDir, 'lavish', 'sb.json'))).toBe(false);
  });

  test('a sandbox without a default route throws', async () => {
    writeFileSync(join(dir, 'net'), '');
    await expect(ensureLavishPort('sb', log, stateDir)).rejects.toThrow('no address on its default route');
  });
});

test("the claude-sbx extension returns the environment next to the mod's", async () => {
  process.env['XDG_STATE_HOME'] = join(dir, 'xdg');
  process.env['HOME'] = dir;
  setPorts(listed(61234));
  const ctx = { sandboxName: 'sb', sandboxHome: '/home/agent', log: () => {}, warn: () => {} } as unknown as SandboxSetupContext;
  const env = (await sandboxSetup(ctx)).settings?.['env'] as Record<string, string>;
  expect(env['LAVISH_AXI_PUBLIC_URL']).toBe('http://127.0.0.1:61234');
  expect(env['CLAUDE_CODE_PLUGIN_DIRS']).toContain('launch-log-plugin');
});
