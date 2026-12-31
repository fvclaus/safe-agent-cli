import { loadLocalState, writeLocalStateKey } from '../local-state.js';
import type { Log } from '../launch-log.js';
import type { MicrophoneChoice } from './microphone-prompt.js';

// Voice dictation in a sandbox opens the host's microphone to every local
// process and every sandbox (see voice.ts), so it needs a yes. The question is
// asked once per machine; either answer is kept in the local state file.

const STATE_KEY = 'microphoneSharing';

export interface MicrophoneConsentOptions {
  statePath: string;
  /** Whether a terminal can show the prompt. */
  interactive: boolean;
  /** Whether voice would work at all; asked only while there is no answer yet, so nobody is asked in vain. */
  voiceAvailable: () => Promise<boolean>;
  prompt: () => Promise<MicrophoneChoice>;
  log: Log;
}

/** Whether the microphone may be shared. Without a terminal and a saved yes it is not. */
export async function resolveMicrophoneConsent(options: MicrophoneConsentOptions): Promise<boolean> {
  const { statePath, log } = options;
  const { state, warning } = loadLocalState(statePath);
  if (warning !== undefined) log('warning', warning);
  const saved = state[STATE_KEY];
  if (saved === true) return true;
  if (saved === false) {
    log('skip', `voice: you chose not to share the microphone (to be asked again, delete "${STATE_KEY}" from ${statePath})`);
    return false;
  }
  if (!options.interactive) {
    log('skip', 'voice: sharing the microphone has to be confirmed once; launch from a terminal to be asked');
    return false;
  }
  if (!(await options.voiceAvailable())) return false;
  const choice = await options.prompt();
  if (choice === 'abort') throw new Error('aborted');
  const share = choice === 'share';
  writeLocalStateKey(statePath, STATE_KEY, share);
  log(share ? 'ok' : 'skip', `voice: ${share ? 'sharing' : 'not sharing'} the microphone (remembered in ${statePath})`);
  return share;
}
