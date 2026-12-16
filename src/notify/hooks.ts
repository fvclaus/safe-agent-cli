// Claude Code reports to the notification relay (relay.ts) through `http`
// hooks: from an sbx sandbox at host.docker.internal (which the network
// policy's `localhost` entry allows), from a session on the host at 127.0.0.1.
// The relay shows a notification when Claude Code's own Notification event
// asks for attention and dismisses it as soon as the conversation moves on.

const HOOK_TIMEOUT_SECONDS = 2;

/** Claude Code's delayed "needs your attention" event, the one that shows a notification. */
export const NOTIFY_SHOW_EVENT = 'Notification';

/** Events that mean the user is back, so whatever the session has on screen is dismissed. */
export const NOTIFY_DISMISS_EVENTS: readonly string[] = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SessionEnd'];

/** Moments that can notify at once instead of waiting for Claude Code's own Notification delay. */
export type NotifyImmediate = 'permission' | 'finished';

/** The hook event that reports each immediate moment. */
export const NOTIFY_IMMEDIATE_EVENTS: Readonly<Record<NotifyImmediate, string>> = {
  permission: 'PermissionRequest',
  finished: 'Stop',
};

export interface HttpHookHandler {
  type: 'http';
  url: string;
  timeout: number;
}

/** One handler of ours under one hook event in settings.json. */
export interface HookRegistration {
  event: string;
  handler: HttpHookHandler;
}

/** The relay's URL as an sbx sandbox reaches it. */
export function sandboxHookUrl(relayPort: number): string {
  return `http://host.docker.internal:${relayPort}/`;
}

/** The relay's URL as a session on the host reaches it. */
export function hostHookUrl(relayPort: number): string {
  return `http://127.0.0.1:${relayPort}/`;
}

/** The events Claude Code should report: the show event, the dismiss events, and one per immediate moment asked for. */
export function notifyHookEvents(immediate: readonly NotifyImmediate[]): string[] {
  return [NOTIFY_SHOW_EVENT, ...NOTIFY_DISMISS_EVENTS, ...immediate.map((moment) => NOTIFY_IMMEDIATE_EVENTS[moment])];
}

/** One relay handler per event to report. */
export function notifyHookRegistrations(url: string, immediate: readonly NotifyImmediate[]): HookRegistration[] {
  return notifyHookEvents(immediate).map((event) => ({
    event,
    handler: { type: 'http', url, timeout: HOOK_TIMEOUT_SECONDS },
  }));
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `settings` with every `http` handler targeting `url` removed, then each
 * registration's handler appended under its event (none removes our hooks
 * altogether). Handlers from anywhere else are kept, in front of ours. Null
 * when nothing changes, or when `hooks` is malformed and left alone.
 */
export function withNotifyHooks(
  settings: Record<string, unknown>,
  url: string,
  registrations: readonly HookRegistration[],
): Record<string, unknown> | null {
  const existing = settings['hooks'] ?? {};
  if (!isPlainObject(existing)) return null;

  const isOurs = (handler: unknown) => isPlainObject(handler) && handler['type'] === 'http' && handler['url'] === url;
  const hooks: Record<string, unknown> = {};
  for (const [event, groups] of Object.entries(existing)) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept: unknown[] = [];
    for (const group of groups) {
      const handlers = isPlainObject(group) ? group['hooks'] : undefined;
      if (!isPlainObject(group) || !Array.isArray(handlers)) {
        kept.push(group);
        continue;
      }
      const rest = handlers.filter((h) => !isOurs(h));
      if (rest.length === handlers.length) kept.push(group);
      else if (rest.length > 0) kept.push({ ...group, hooks: rest });
    }
    if (kept.length > 0) hooks[event] = kept;
  }

  for (const { event, handler } of registrations) {
    const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    hooks[event] = [...groups, { hooks: [handler] }];
  }

  const next = { ...settings };
  if (Object.keys(hooks).length > 0) next['hooks'] = hooks;
  else delete next['hooks'];
  return JSON.stringify(next) === JSON.stringify(settings) ? null : next;
}
