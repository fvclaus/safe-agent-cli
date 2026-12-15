import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelayServer, RELAY_SERVICE } from '../src/sbx/notify/relay.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function startRelay(command: string, logs: string[] = []): Promise<string> {
  const server: Server = createRelayServer(command, (m) => logs.push(m));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-relay-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('notification relay', () => {
  test("hands the hook's JSON to the command on stdin and answers at once", async () => {
    const out = join(tempDir(), 'payload.json');
    const url = await startRelay(`cat > '${out}'`);
    const payload = JSON.stringify({ hook_event_name: 'Stop', session_id: 'abc' });
    const res = await fetch(url, { method: 'POST', body: payload, headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(204);
    await waitFor(() => existsSync(out) && readFileSync(out, 'utf8') === payload);
  });

  test('does not wait for a slow command', async () => {
    const url = await startRelay('sleep 5');
    const started = Date.now();
    const res = await fetch(url, { method: 'POST', body: '{}' });
    expect(res.status).toBe(204);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('logs a failing command with its stderr', async () => {
    const logs: string[] = [];
    const url = await startRelay('echo broken >&2; exit 3', logs);
    await fetch(url, { method: 'POST', body: '{}' });
    await waitFor(() => logs.length > 0);
    expect(logs[0]).toBe('sbxNotifyCommand exited with 3: broken');
  });

  test('answers GET with its service name, which tells our relay from a stranger', async () => {
    const url = await startRelay('true');
    const body = (await (await fetch(url)).json()) as { service: string; pid: number };
    expect(body).toEqual({ service: RELAY_SERVICE, pid: process.pid });
  });

  test('refuses other methods', async () => {
    const url = await startRelay('true');
    expect((await fetch(url, { method: 'PUT', body: '{}' })).status).toBe(405);
  });
});
