import { spawnSync } from 'node:child_process';

export type ClipboardResult = { ok: true; tool: string } | { ok: false; reason: string };

/** Runs `argv` with `input` on stdin and returns how it ended; `missing` when the program is not installed. */
export type ClipboardRunner = (argv: string[], input: string) => { missing: true } | { missing: false; failure?: string };

/** The clipboard programs to try, in order, for this session. */
export function clipboardCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[][] {
  if (platform === 'darwin') return [['pbcopy']];
  return [
    ...(env['WAYLAND_DISPLAY'] ? [['wl-copy']] : []),
    ...(env['DISPLAY'] ? [['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']] : []),
  ];
}

// wl-copy, xclip and xsel leave a background process behind that serves the
// clipboard and inherits the stdio it was started with: stdout and stderr are
// ignored, since spawnSync would otherwise wait for that process to end.
const runClipboardProgram: ClipboardRunner = (argv, input) => {
  const [program, ...args] = argv;
  const result = spawnSync(program!, args, { input, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000 });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { missing: true };
    return { missing: false, failure: `${program}: ${result.error.message}` };
  }
  if (result.status !== 0) return { missing: false, failure: `${program} exited with ${result.status ?? result.signal}` };
  return { missing: false };
};

/** Puts `text` on the system clipboard with the first clipboard program that works. */
export function copyToClipboard(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  run: ClipboardRunner = runClipboardProgram,
): ClipboardResult {
  const candidates = clipboardCandidates(env, platform);
  if (candidates.length === 0) return { ok: false, reason: 'no graphical session (neither WAYLAND_DISPLAY nor DISPLAY is set)' };
  const failures: string[] = [];
  for (const argv of candidates) {
    const outcome = run(argv, text);
    if (outcome.missing) continue;
    if (outcome.failure === undefined) return { ok: true, tool: argv[0]! };
    failures.push(outcome.failure);
  }
  if (failures.length > 0) return { ok: false, reason: failures.join('; ') };
  const names = candidates.map((argv) => argv[0]);
  return { ok: false, reason: names.length === 1 ? `${names[0]} is not installed` : `none of ${names.join(', ')} is installed` };
}
