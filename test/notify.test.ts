import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gvString, type NotifyBackend } from '../src/notify/backend.js';
import { hostHookUrl, notifyHookEvents, notifyHookRegistrations, sandboxHookUrl, withNotifyHooks } from '../src/notify/hooks.js';
import { createNotifier } from '../src/notify/notifier.js';
import { planNotification } from '../src/notify/plan.js';
import { relayOptionsFrom } from '../src/notify/relay.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('hook URLs', () => {
  test('a sandbox reaches the relay through host.docker.internal, a host session through the loopback', () => {
    expect(sandboxHookUrl(23014)).toBe('http://host.docker.internal:23014/');
    expect(hostHookUrl(23014)).toBe('http://127.0.0.1:23014/');
  });
});

describe('notifyHookEvents', () => {
  test('by default only the delayed Notification event and the dismiss events', () => {
    expect(notifyHookEvents([])).toEqual(['Notification', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SessionEnd']);
  });

  test('adds PermissionRequest and Stop for the immediate moments', () => {
    expect(notifyHookEvents(['permission', 'finished']).slice(-2)).toEqual(['PermissionRequest', 'Stop']);
  });
});

describe('withNotifyHooks and immediate moments', () => {
  test('switching the immediate moments swaps the handlers without duplicating them', () => {
    const url = hostHookUrl(1);
    const ours = { type: 'http', url, timeout: 2 };
    const withPermission = withNotifyHooks({}, url, notifyHookRegistrations(url, ['permission'])) as Record<string, unknown>;
    expect(Object.keys(withPermission['hooks'] as object)).toContain('PermissionRequest');
    const back = withNotifyHooks(withPermission, url, notifyHookRegistrations(url, [])) as Record<string, unknown>;
    const hooks = back['hooks'] as Record<string, unknown>;
    expect(Object.keys(hooks)).not.toContain('PermissionRequest');
    expect(hooks['Notification']).toEqual([{ hooks: [ours] }]);
  });
});

describe('relayOptionsFrom', () => {
  test('none when notifications are off, otherwise timeout and debug', () => {
    expect(relayOptionsFrom({ notifications: false, notifyTimeoutSeconds: 30, notifyDebug: false })).toBeUndefined();
    expect(relayOptionsFrom({ notifications: true, notifyTimeoutSeconds: 0, notifyDebug: true })).toEqual({
      timeoutSeconds: 0,
      debug: true,
    });
  });
});

describe('planNotification', () => {
  const base = { session_id: 'abcdef12-3456-7890', cwd: '/home/x/my-project' };

  test('shows permission, idle and elicitation notifications', () => {
    for (const notification_type of ['permission_prompt', 'idle_prompt', 'elicitation_dialog']) {
      expect(
        planNotification({ ...base, hook_event_name: 'Notification', notification_type, message: 'Claude needs your permission' }),
      ).toEqual({
        kind: 'show',
        session: 'abcdef12-3456-7890',
        title: 'Claude Code · my-project · abcdef12',
        body: 'Claude needs your permission',
      });
    }
  });

  test('dismisses on the events that mean the user is back', () => {
    for (const hook_event_name of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SessionEnd']) {
      expect(planNotification({ ...base, hook_event_name })).toEqual({ kind: 'dismiss', session: 'abcdef12-3456-7890' });
    }
  });

  test('says why it ignored something', () => {
    expect(planNotification({ ...base, hook_event_name: 'Notification', notification_type: 'auth_success' })).toEqual({
      kind: 'ignore',
      reason: 'Notification of type auth_success is not shown',
    });
    expect(planNotification({ ...base, hook_event_name: 'SubagentStop' })).toEqual({
      kind: 'ignore',
      reason: 'event SubagentStop is not handled',
    });
    expect(planNotification({ hook_event_name: 'PreToolUse' })).toEqual({
      kind: 'ignore',
      reason: 'PreToolUse without a usable session_id',
    });
  });

  test('PermissionRequest shows at once, with a question-specific body for AskUserQuestion', () => {
    expect(planNotification({ ...base, hook_event_name: 'PermissionRequest', tool_name: 'Bash' })).toMatchObject({
      kind: 'show',
      body: 'Claude needs your permission',
    });
    expect(planNotification({ ...base, hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion' })).toMatchObject({
      body: 'Claude is asking you a question',
    });
  });

  test("Stop shows 'finished' unless background tasks still run", () => {
    expect(planNotification({ ...base, hook_event_name: 'Stop', background_tasks: [] })).toMatchObject({
      kind: 'show',
      body: 'Claude has finished',
    });
    expect(planNotification({ ...base, hook_event_name: 'Stop', background_tasks: [{ status: 'done' }, { status: 'running' }] })).toEqual({
      kind: 'ignore',
      reason: 'Stop while 1 background task(s) still run',
    });
  });

  test('ignores payloads without a usable session id or that are not objects', () => {
    expect(planNotification({ hook_event_name: 'PreToolUse', session_id: '../' })).toMatchObject({ kind: 'ignore' });
    expect(planNotification('PreToolUse')).toMatchObject({ kind: 'ignore' });
    expect(planNotification(null)).toMatchObject({ kind: 'ignore' });
  });

  test('falls back to a generic body and tolerates a missing cwd', () => {
    expect(planNotification({ session_id: 's1', hook_event_name: 'Notification', notification_type: 'idle_prompt' })).toEqual({
      kind: 'show',
      session: 's1',
      title: 'Claude Code · s1',
      body: 'Claude needs your attention',
    });
  });

  test('flattens control characters and caps the body', () => {
    const action = planNotification({
      ...base,
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
      message: `line one\nline\ttwo${'x'.repeat(500)}`,
    });
    expect(action.kind === 'show' && action.body.startsWith('line one line two')).toBe(true);
    expect(action.kind === 'show' && action.body.length).toBe(300);
  });
});

describe('gvString', () => {
  test('quotes and escapes backslashes and single quotes', () => {
    expect(gvString("it's a \\ test")).toBe("'it\\'s a \\\\ test'");
  });
});

describe('createNotifier', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function setup(timeoutSeconds: number, activeAtStart?: unknown, failShows = 0) {
    const dir = mkdtempSync(join(tmpdir(), 'notifier-'));
    dirs.push(dir);
    const activePath = join(dir, 'active.json');
    if (activeAtStart) writeFileSync(activePath, JSON.stringify(activeAtStart));
    const calls: string[] = [];
    const logs: string[] = [];
    let nextId = 100;
    let failures = failShows;
    const backend: NotifyBackend = {
      async show(session, title, body, replaces) {
        if (failures-- > 0) throw new Error('no desktop');
        calls.push(`show ${session} "${title}" "${body}" replaces=${replaces}`);
        return nextId++;
      },
      async dismiss(session, id) {
        calls.push(`dismiss ${session} id=${id}`);
      },
    };
    const notifier = createNotifier(backend, activePath, timeoutSeconds, (m) => logs.push(m));
    return { notifier, calls, logs, activePath };
  }

  const show = (session: string, message = 'm') => ({
    hook_event_name: 'Notification',
    session_id: session,
    cwd: '/p',
    notification_type: 'permission_prompt',
    message,
  });
  const dismiss = (session: string) => ({ hook_event_name: 'PreToolUse', session_id: session });

  test('a second notification for a session replaces the first', async () => {
    const { notifier, calls } = setup(0);
    await notifier.handle(show('s1', 'first'));
    await notifier.handle(show('s1', 'second'));
    expect(calls).toEqual([
      'show s1 "Claude Code · p · s1" "first" replaces=undefined',
      'show s1 "Claude Code · p · s1" "second" replaces=100',
    ]);
  });

  test("a dismiss event closes the session's notification once, and does nothing when none is up", async () => {
    const { notifier, calls, logs } = setup(0);
    await notifier.handle(dismiss('s1'));
    await notifier.handle(show('s1'));
    await notifier.handle(dismiss('s1'));
    await notifier.handle(dismiss('s1'));
    expect(calls.filter((c) => c.startsWith('dismiss'))).toEqual(['dismiss s1 id=100']);
    expect(logs[0]).toBe('ignored: dismiss for s1, nothing on screen');
  });

  test('a dismiss that arrives while the show is still on its way closes it', async () => {
    const { notifier, calls } = setup(0);
    const showing = notifier.handle(show('s1'));
    await notifier.handle(dismiss('s1'));
    await showing;
    expect(calls).toEqual(['show s1 "Claude Code · p · s1" "m" replaces=undefined', 'dismiss s1 id=100']);
  });

  test('sessions are independent', async () => {
    const { notifier, calls } = setup(0);
    await notifier.handle(show('s1'));
    await notifier.handle(show('s2'));
    await notifier.handle(dismiss('s1'));
    expect(calls.filter((c) => c.startsWith('dismiss'))).toEqual(['dismiss s1 id=100']);
  });

  test('dismisses by itself after the timeout, and timeout 0 keeps it up', async () => {
    const timed = setup(0.05);
    const kept = setup(0);
    await timed.notifier.handle(show('s1'));
    await kept.notifier.handle(show('s1'));
    await sleep(200);
    expect(timed.calls.filter((c) => c.startsWith('dismiss'))).toEqual(['dismiss s1 id=100']);
    expect(kept.calls.filter((c) => c.startsWith('dismiss'))).toEqual([]);
  });

  test('a successor relay closes what its predecessor left on screen', async () => {
    const first = setup(0);
    await first.notifier.handle(show('s1'));
    const second = setup(0, JSON.parse(readFileSync(first.activePath, 'utf8')));
    await second.notifier.handle(dismiss('s1'));
    expect(second.calls).toEqual(['dismiss s1 id=100']);
  });

  test('a successor re-arms the timers of leftover notifications', async () => {
    const { notifier, calls } = setup(0.05, { s1: { id: 7, shownAt: Date.now() } });
    notifier.rearm();
    await sleep(200);
    expect(calls).toEqual(['dismiss s1 id=7']);
  });

  test('a failing backend is logged and does not break later events', async () => {
    const { notifier, calls, logs } = setup(0, undefined, 1);
    await notifier.handle(show('s1'));
    await notifier.handle(show('s1'));
    await notifier.handle(dismiss('s1'));
    expect(logs[0]).toBe('error for session s1: no desktop');
    expect(calls).toEqual(['show s1 "Claude Code · p · s1" "m" replaces=undefined', 'dismiss s1 id=100']);
  });
});
