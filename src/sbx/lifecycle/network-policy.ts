import { createInterface } from 'node:readline/promises';
import { ErrorWithFixCommands } from '../../launch-log.js';
import { requireOk, runCommand, type CommandResult } from '../../run-command.js';
import { withTerminal } from '../../reporting/events.js';
import { info, ok } from './stage-log.js';

/** What sbx-claude-code's own features need: the hub, the relay and voice are reached as host.docker.internal, which sbx resolves to the host's localhost. */
export const REQUIRED_NETWORK_ALLOW = ['localhost'] as const;

const POLICIES = ['allow-all', 'balanced', 'deny-all'] as const;

export type NetworkPolicyStatus = 'initialized' | 'uninitialized' | 'unknown';

export function networkPolicyStatusOf(result: CommandResult): NetworkPolicyStatus {
  if (result.exitCode === 0) return 'initialized';
  return /global network policy has not been initialized/i.test(result.stderr + result.stdout) ? 'uninitialized' : 'unknown';
}

/** `unknown` covers every other failure of `sbx policy ls` (e.g. not signed in): the later `sbx policy allow` reports it. */
export async function networkPolicyStatus(): Promise<NetworkPolicyStatus> {
  return networkPolicyStatusOf(await runCommand(['sbx', 'policy', 'ls']));
}

/** sbx's machine-wide network policy needs a one-time `sbx policy init`; asks which one (default balanced). Without a terminal the launch stops. */
export async function ensureNetworkPolicyInitialized(status: NetworkPolicyStatus): Promise<void> {
  if (status !== 'uninitialized') return;
  if (!process.stdin.isTTY) {
    throw new ErrorWithFixCommands(
      "sbx's network policy is not initialized; initialize it once (allow-all or deny-all instead of balanced also work):",
      ['sbx policy init balanced'],
    );
  }
  const answer = await withTerminal(async () => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const reply = await rl.question(
        `sbx's machine-wide network policy is not initialized yet (one-time setup).\nPolicy (${POLICIES.join(', ')}) [balanced]: `,
      );
      return reply.trim() || 'balanced';
    } finally {
      rl.close();
    }
  });
  if (!(POLICIES as readonly string[]).includes(answer)) {
    throw new Error(`unknown policy ${answer} (expected ${POLICIES.join(', ')})`);
  }
  requireOk(await runCommand(['sbx', 'policy', 'init', answer]), 'sbx policy init');
  ok(`initialized sbx's network policy: ${answer}`);
}

/** Adds `localhost` and `extra` (the user's and the project's hosts) to sbx's machine-wide policy. */
export async function applyNetworkAllow(extra: readonly string[]): Promise<void> {
  const hosts = [...new Set([...REQUIRED_NETWORK_ALLOW, ...extra])];
  const result = await runCommand(['sbx', 'policy', 'allow', 'network', hosts.join(',')]);
  for (const line of result.stdout.split('\n')) {
    if (line.trim() && !line.includes('Already covered in policy')) info(line.trim());
  }
  requireOk(result, 'sbx policy allow network');
  ok(`network policy allows ${hosts.length} host pattern(s)`);
}
