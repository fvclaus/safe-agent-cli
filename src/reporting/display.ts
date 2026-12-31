import { addSink, closeReporting, reportLogFile, setDisplay } from './events.js';
import { liveProgressSink } from './live-progress.js';
import { fileSink } from './plain.js';

/** Set to anything, it keeps the plain lines in a terminal. */
export const PLAIN_LOG_ENV = 'SAFE_AGENT_CLI_PLAIN_LOG';

/** Live progress needs a terminal that redraws and colors. */
export function wantsLiveProgress(env: NodeJS.ProcessEnv, isTTY: boolean): boolean {
  return isTTY && !env[PLAIN_LOG_ENV] && !env['NO_COLOR'] && env['TERM'] !== 'dumb';
}

/** Shows live progress where the terminal can, and writes everything reported from now on to the file `logPath`. */
export function startReporting(logPath: string): void {
  if (wantsLiveProgress(process.env, Boolean(process.stderr.isTTY))) setDisplay(liveProgressSink());
  addSink(fileSink(logPath));
  reportLogFile(logPath);
  process.once('exit', closeReporting);
}
