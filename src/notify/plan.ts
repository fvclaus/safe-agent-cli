import { posix } from 'node:path';
import { isPlainObject, NOTIFY_DISMISS_EVENTS, NOTIFY_IMMEDIATE_EVENTS, NOTIFY_SHOW_EVENT } from './hooks.js';

// What one hook payload asks the relay to do. Only the Notification types
// below show anything; the dismiss events clear whatever the session has on
// screen.

const NOTIFY_TYPES = new Set(['permission_prompt', 'idle_prompt', 'elicitation_dialog']);
const NOTIFY_FALLBACK_BODY = 'Claude needs your attention';
const NOTIFY_BODY_MAX_LENGTH = 300;

export type NotifyAction =
  | { kind: 'ignore'; reason: string }
  | { kind: 'dismiss'; session: string }
  | { kind: 'show'; session: string; title: string; body: string };

/** Control characters become spaces and the text is capped, so nothing a hook payload carries can garble the notifier's arguments. */
function displayText(raw: string, maxLength: number): string {
  return raw
    // eslint-disable-next-line no-control-regex -- stripping them is the point
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function planNotification(payload: unknown): NotifyAction {
  if (!isPlainObject(payload)) return { kind: 'ignore', reason: 'payload is not a JSON object' };
  const event = payload['hook_event_name'];
  const session = String(payload['session_id'] ?? '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 64);
  if (typeof event !== 'string') return { kind: 'ignore', reason: 'no hook_event_name' };
  if (!session) return { kind: 'ignore', reason: `${event} without a usable session_id` };

  if (NOTIFY_DISMISS_EVENTS.includes(event)) return { kind: 'dismiss', session };

  let message = '';
  if (event === NOTIFY_SHOW_EVENT) {
    const type = String(payload['notification_type']);
    if (!NOTIFY_TYPES.has(type)) return { kind: 'ignore', reason: `Notification of type ${type} is not shown` };
    message = typeof payload['message'] === 'string' ? displayText(payload['message'], NOTIFY_BODY_MAX_LENGTH) : '';
  } else if (event === NOTIFY_IMMEDIATE_EVENTS.permission) {
    message = payload['tool_name'] === 'AskUserQuestion' ? 'Claude is asking you a question' : 'Claude needs your permission';
  } else if (event === NOTIFY_IMMEDIATE_EVENTS.finished) {
    // Stop also fires while background agents still run; the Stop after the last one is the real "finished".
    const tasks = Array.isArray(payload['background_tasks']) ? payload['background_tasks'] : [];
    const running = tasks.filter((t) => isPlainObject(t) && t['status'] === 'running').length;
    if (running > 0) return { kind: 'ignore', reason: `Stop while ${running} background task(s) still run` };
    message = 'Claude has finished';
  } else {
    return { kind: 'ignore', reason: `event ${event} is not handled` };
  }

  const cwd = typeof payload['cwd'] === 'string' ? payload['cwd'] : '';
  const project = displayText(posix.basename(cwd), 80);
  return {
    kind: 'show',
    session,
    title: ['Claude Code', project, session.slice(0, 8)].filter(Boolean).join(' · '),
    body: message || NOTIFY_FALLBACK_BODY,
  };
}
