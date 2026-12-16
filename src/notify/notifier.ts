import { readJsonFile, writeJsonFile } from '../state-files.js';
import type { NotifyBackend } from './backend.js';
import { planNotification } from './plan.js';

interface ActiveNotification {
  /** The id the desktop assigned. */
  id?: number;
  shownAt: number;
}

export interface Notifier {
  /** Applies one hook payload; resolves once the backend has done it. */
  handle(payload: unknown): Promise<void>;
  /** Re-arms the dismiss timers of notifications a previous relay left on screen. */
  rearm(): void;
}

/**
 * The relay's logic, apart from the HTTP server and the real desktop so tests
 * can drive it. What is on screen is persisted to `activePath`, because the
 * relay is replaced on every launch and its successor must still be able to
 * close what the old one opened. Work per session is serialized so a dismiss
 * can't overtake the show it follows. A `timeoutSeconds` of 0 keeps a
 * notification until a dismiss event.
 */
export function createNotifier(
  backend: NotifyBackend,
  activePath: string,
  timeoutSeconds: number,
  log: (message: string) => void,
): Notifier {
  const active = readJsonFile<Record<string, ActiveNotification>>(activePath) ?? {};
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const queues = new Map<string, Promise<void>>();

  const persist = () => writeJsonFile(activePath, active);

  const clearTimer = (session: string) => {
    const timer = timers.get(session);
    if (timer) clearTimeout(timer);
    timers.delete(session);
  };

  const enqueue = (session: string, task: () => Promise<void>): Promise<void> => {
    const next = (queues.get(session) ?? Promise.resolve()).then(task).catch((e: unknown) => {
      log(`error for session ${session}: ${e instanceof Error ? e.message : String(e)}`);
    });
    queues.set(session, next);
    void next.then(() => {
      if (queues.get(session) === next) queues.delete(session);
    });
    return next;
  };

  const dismiss = async (session: string) => {
    clearTimer(session);
    const entry = active[session];
    if (!entry) return;
    delete active[session];
    persist();
    await backend.dismiss(session, entry.id);
    log(`dismissed ${session}`);
  };

  const armTimer = (session: string, delayMs: number) => {
    if (timeoutSeconds <= 0) return;
    timers.set(
      session,
      setTimeout(() => void enqueue(session, () => dismiss(session)), Math.max(0, delayMs)),
    );
  };

  const show = async (session: string, title: string, body: string) => {
    clearTimer(session);
    const id = await backend.show(session, title, body, active[session]?.id);
    active[session] = { ...(id === undefined ? {} : { id }), shownAt: Date.now() };
    persist();
    armTimer(session, timeoutSeconds * 1000);
    log(`showed ${session}`);
  };

  return {
    handle(payload) {
      const action = planNotification(payload);
      if (action.kind === 'ignore') {
        log(`ignored: ${action.reason}`);
        return Promise.resolve();
      }
      if (action.kind === 'dismiss') {
        // Almost every tool call lands here; skip the queue when nothing is on screen or on its way there.
        if (!active[action.session] && !queues.has(action.session)) {
          log(`ignored: dismiss for ${action.session}, nothing on screen`);
          return Promise.resolve();
        }
        return enqueue(action.session, () => dismiss(action.session));
      }
      return enqueue(action.session, () => show(action.session, action.title, action.body));
    },
    rearm() {
      for (const [session, entry] of Object.entries(active)) {
        armTimer(session, entry.shownAt + timeoutSeconds * 1000 - Date.now());
      }
    },
  };
}
