// The host-side listeners (sbx-claude-code's messaging hub and voice, and the
// notification relay that sbx-claude-code and safe-claude-code share) bind the host's loopback, which every account on the
// machine shares. Each account therefore gets its own block of three ports,
// derived from its uid: stateless, the same on every launch, and never the
// block of another account (claude-generic, run by another account, uses
// 8765-8767 and 4713, below every block here).

const PORT_BASE = 20000;
const PORTS_PER_ACCOUNT = 3;
const ACCOUNT_SLOTS = 10000;

export interface HostPorts {
  /** The messaging hub, 127.0.0.1. */
  hub: number;
  /** PipeWire's PulseAudio TCP module, 127.0.0.1. */
  voice: number;
  /** The desktop notification relay, 127.0.0.1. */
  relay: number;
}

export function hostPorts(uid: number = process.getuid?.() ?? 0): HostPorts {
  const base = PORT_BASE + (uid % ACCOUNT_SLOTS) * PORTS_PER_ACCOUNT;
  return { hub: base, voice: base + 1, relay: base + 2 };
}
