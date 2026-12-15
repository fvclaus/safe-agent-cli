// The sandbox is a microVM with no route to the host's desktop, so its
// settings.json gets `http` hooks that POST each hook event to the relay on
// the host (reached as host.docker.internal, which the network policy's
// `localhost` entry allows). The relay hands every payload to the user's
// sbxNotifyCommand; which events matter is that command's business.

const HOOK_TIMEOUT_SECONDS = 2;

/** Every event a desktop notifier typically shows on or dismisses on. */
export const NOTIFY_HOOK_EVENTS = [
  'Notification',
  'PermissionRequest',
  'Stop',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'SessionEnd',
] as const;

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

export function notifyHookUrl(relayPort: number): string {
  return `http://host.docker.internal:${relayPort}/`;
}

export function notifyHookRegistrations(relayPort: number): HookRegistration[] {
  return NOTIFY_HOOK_EVENTS.map((event) => ({
    event,
    handler: { type: 'http', url: notifyHookUrl(relayPort), timeout: HOOK_TIMEOUT_SECONDS },
  }));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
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
