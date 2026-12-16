import { spawn } from 'node:child_process';

/** A GVariant text-format string literal, for gdbus arguments. */
export function gvString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export interface NotifyBackend {
  /** Shows the session's notification, replacing `replaces` if the desktop handed out an id for it. Returns the id to close it with. */
  show(session: string, title: string, body: string, replaces: number | undefined): Promise<number | undefined>;
  dismiss(session: string, id: number | undefined): Promise<void>;
}

/** Runs a program to its end; its stdout, or an error naming its exit code and stderr. */
function runProgram(cmd: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const [file, ...args] = cmd;
    if (file === undefined) {
      reject(new Error('empty command'));
      return;
    }
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${file} exited with ${code}: ${stderr.trim()}`));
    });
  });
}

const FDO_NOTIFICATIONS = 'org.freedesktop.Notifications';
const FDO_PATH = '/org/freedesktop/Notifications';

/**
 * The classic freedesktop interface through gdbus: works on GNOME and KDE
 * without registering an app identity, and hands out ids that replace and close
 * a notification. Urgency "critical" keeps it on screen and expire_timeout 0
 * means "never": the relay's own timer does the dismissing.
 */
export const linuxBackend: NotifyBackend = {
  async show(_session, title, body, replaces) {
    const out = await runProgram([
      'gdbus', 'call', '--session',
      '--dest', FDO_NOTIFICATIONS,
      '--object-path', FDO_PATH,
      '--method', `${FDO_NOTIFICATIONS}.Notify`,
      gvString('Claude Code'),
      String(replaces ?? 0),
      gvString(''),
      gvString(title),
      gvString(body),
      '[]',
      "{'urgency': <byte 2>}",
      '0',
    ]);
    const id = /uint32 (\d+)/.exec(out)?.[1];
    return id === undefined ? undefined : Number(id);
  },
  async dismiss(_session, id) {
    if (id === undefined) return;
    await runProgram([
      'gdbus', 'call', '--session',
      '--dest', FDO_NOTIFICATIONS,
      '--object-path', FDO_PATH,
      '--method', `${FDO_NOTIFICATIONS}.CloseNotification`,
      String(id),
    ]);
  },
};
