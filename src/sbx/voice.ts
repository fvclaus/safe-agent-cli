import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonFile, sbxStateDir, writeJsonFile } from './lifecycle/records.js';
import { runCommand } from './lifecycle/sbx-cli.js';
import { warn } from './lifecycle/stage-log.js';

// Voice dictation in a sandbox: Claude Code records with SoX's `rec`, which
// the default image points at the host's sound server (PULSE_SERVER, passed
// per launch). The host side is PipeWire's PulseAudio TCP module, listening on
// 127.0.0.1 without authentication on this account's voice port (see
// host-ports.ts): while it is loaded, every local process and every sandbox can
// use the microphone. That needs the user's consent (microphone-consent.ts);
// with it, the messaging hub loads the module when it starts and unloads it when
// it exits (see messaging/bridge.ts runHub).

const VOICE_MODULE = 'module-native-protocol-tcp';

/** The PULSE_SERVER a sandbox uses to reach the host's TCP module on `port`. */
export function pulseServer(port: number): string {
  return `tcp:host.docker.internal:${port}`;
}

/** The id of a loaded TCP module listening on `port`, from `pactl list short modules` (tab-separated: id, name, arguments); null when there is none. A module without `port=` listens on 4713, PulseAudio's default. */
export function findVoiceModule(pactlListShortModules: string, port: number): number | null {
  for (const line of pactlListShortModules.split('\n')) {
    const [id, name, args = ''] = line.split('\t');
    if (name !== VOICE_MODULE || !id || !/^\d+$/.test(id)) continue;
    const modulePort = /(?:^|\s)port=(\d+)/.exec(args)?.[1] ?? '4713';
    if (Number(modulePort) === port) return Number(id);
  }
  return null;
}

/** Holds the id of the module this code loaded, so a hub that died without unloading it lets its successor recognise (and later unload) it. */
function ownedModulePath(): string {
  return join(sbxStateDir(), 'voice-module.json');
}

function ownedModuleId(): number | undefined {
  const id = readJsonFile<{ id?: unknown }>(ownedModulePath())?.id;
  return typeof id === 'number' ? id : undefined;
}

/**
 * Makes the host's sound server listen on 127.0.0.1:`port`. Returns the id of
 * the module to unload later, or null when there is nothing of ours to unload:
 * a module on that port that this code did not load is used and left alone,
 * and a failure is logged.
 */
export async function loadVoiceModule(port: number, log: (message: string) => void): Promise<number | null> {
  const listing = await runCommand(['pactl', 'list', 'short', 'modules']);
  if (listing.exitCode !== 0) {
    log(`voice off: 'pactl list short modules' failed: ${listing.stderr.trim() || `exit code ${listing.exitCode}`}`);
    return null;
  }
  const existing = findVoiceModule(listing.stdout, port);
  if (existing !== null) {
    if (existing === ownedModuleId()) {
      log(`voice: module ${existing} already listens on 127.0.0.1:${port}`);
      return existing;
    }
    log(`voice: module ${existing} (not loaded by safe-agent-cli) already listens on 127.0.0.1:${port}; left loaded on exit`);
    return null;
  }
  const load = await runCommand([
    'pactl', 'load-module', VOICE_MODULE, 'listen=127.0.0.1', `port=${port}`, 'auth-anonymous=1',
  ]);
  const id = load.stdout.trim();
  if (load.exitCode !== 0 || !/^\d+$/.test(id)) {
    log(`voice off: 'pactl load-module ${VOICE_MODULE}' failed: ${load.stderr.trim() || `exit code ${load.exitCode}`}`);
    return null;
  }
  writeJsonFile(ownedModulePath(), { id: Number(id) });
  log(`voice: module ${id} listens on 127.0.0.1:${port}; every local process and sandbox can use the microphone until the hub exits`);
  return Number(id);
}

/** Unloads module `id`, one that loadVoiceModule returned, and forgets it. */
export async function unloadVoiceModule(id: number): Promise<void> {
  const unload = await runCommand(['pactl', 'unload-module', String(id)]);
  if (unload.exitCode !== 0) {
    throw new Error(
      `'pactl unload-module ${id}' failed (${unload.stderr.trim() || `exit code ${unload.exitCode}`}); ` +
        `run it yourself to stop sharing the microphone`,
    );
  }
  if (ownedModuleId() === id) rmSync(ownedModulePath(), { force: true });
}

/** For a hub that may not share the microphone: unloads the module of a predecessor that died without doing so. */
export async function unloadLeftoverVoiceModule(port: number, log: (message: string) => void): Promise<void> {
  const owned = ownedModuleId();
  if (owned === undefined) return;
  const listing = await runCommand(['pactl', 'list', 'short', 'modules']);
  if (listing.exitCode !== 0) {
    log(`voice: cannot tell whether module ${owned} still shares the microphone: ${listing.stderr.trim() || `exit code ${listing.exitCode}`}`);
    return;
  }
  if (findVoiceModule(listing.stdout, port) === owned) {
    await unloadVoiceModule(owned);
    log(`voice: unloaded module ${owned}, left behind by an earlier hub`);
  } else rmSync(ownedModulePath(), { force: true });
}

/** Whether the sandbox's image has the voice setup of the default Dockerfile: SoX's `rec` with its PulseAudio backend. Warns when it doesn't; the launch goes on without voice. */
export async function voiceReadyInSandbox(sandboxName: string): Promise<boolean> {
  const script = "command -v rec >/dev/null && sox -h 2>&1 | grep -q '^AUDIO DEVICE DRIVERS:.* pulseaudio'";
  const result = await runCommand(['sbx', 'exec', sandboxName, 'bash', '-c', script]);
  if (result.exitCode === 0) return true;
  warn(
    "voice off: the sandbox's image lacks SoX's `rec` with the PulseAudio backend. " +
      'Start your Dockerfile with `FROM safe-agent-cli/default:latest` to inherit the voice setup.',
  );
  return false;
}
