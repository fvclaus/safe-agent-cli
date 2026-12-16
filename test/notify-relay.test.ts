import { afterEach, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Notifier } from '../src/notify/notifier.js';
import { createRelayServer, RELAY_SERVICE } from '../src/notify/relay.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A relay server on a free port whose notifier records payloads; `handled` resolves only when released. */
async function startRelay(debug = false) {
  const payloads: unknown[] = [];
  const logs: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const notifier: Notifier = {
    handle: async (payload) => {
      payloads.push(payload);
      await gate;
    },
    rearm: () => undefined,
  };
  const server: Server = createRelayServer(notifier, debug, (m) => logs.push(m));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    release();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, payloads, logs };
}

describe('notification relay server', () => {
  test("hands the hook's JSON to the notifier and answers without waiting for the desktop", async () => {
    const { url, payloads } = await startRelay();
    const payload = { hook_event_name: 'Stop', session_id: 'abc' };
    const res = await fetch(url, { method: 'POST', body: JSON.stringify(payload) });
    expect(res.status).toBe(204);
    expect(payloads).toEqual([payload]);
  });

  test('refuses a body that is not JSON, and logs it', async () => {
    const { url, payloads, logs } = await startRelay();
    expect((await fetch(url, { method: 'POST', body: 'nope' })).status).toBe(400);
    expect(payloads).toEqual([]);
    expect(logs).toEqual(['bad request: body is not JSON (4 bytes)']);
  });

  test('logs the raw payload only in debug mode', async () => {
    const quiet = await startRelay();
    const loud = await startRelay(true);
    await fetch(quiet.url, { method: 'POST', body: '{}' });
    await fetch(loud.url, { method: 'POST', body: '{}' });
    expect(quiet.logs).toEqual([]);
    expect(loud.logs).toEqual(['payload: {}']);
  });

  test('answers GET with its service name, which tells our relay from a stranger', async () => {
    const { url } = await startRelay();
    expect(await (await fetch(url)).json()).toEqual({ service: RELAY_SERVICE, pid: process.pid });
  });

  test('refuses other methods', async () => {
    const { url } = await startRelay();
    expect((await fetch(url, { method: 'PUT', body: '{}' })).status).toBe(405);
  });
});
