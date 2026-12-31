import { runCommand } from '../../run-command.js';
import { ok, skip, warn } from './stage-log.js';

// sbx keeps sandboxes away from the host's clipboard unless told otherwise.
// Both settings are machine-wide and reach running sandboxes too: every
// sandbox can then read images from the clipboard and write text to it.

/** Ctrl+V of an image into Claude, and copying from Claude to the host. */
const CLIPBOARD_SETTINGS = ['clipboard.imagePaste', 'clipboard.textCopy'] as const;

/** Turns both settings on. `enabled` false (sbxClipboard) leaves them as they are, so what the user set with `sbx settings set` stays. A failure warns: the sandbox works without the clipboard. */
export async function shareClipboard(enabled: boolean, run: typeof runCommand = runCommand): Promise<void> {
  if (!enabled) {
    skip('clipboard: sbx settings left as they are ("sbxClipboard": false)');
    return;
  }
  const failures = await Promise.all(
    CLIPBOARD_SETTINGS.map(async (key) => {
      const result = await run(['sbx', 'settings', 'set', key, 'true']);
      if (result.exitCode === 0) return false;
      warn(`could not turn on ${key}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
      return true;
    }),
  );
  if (!failures.includes(true)) ok('clipboard shared: paste images into Claude, copy text out');
}
