import { runRelay } from './relay.js';

// The detached notification relay, started by ensureNotifyRelay as
// `bun relay-main.ts <port> <timeout seconds> <debug|quiet>`.

const [port, timeout, debug] = process.argv.slice(2);
runRelay(Number(port), { timeoutSeconds: Number(timeout), debug: debug === 'debug' });
