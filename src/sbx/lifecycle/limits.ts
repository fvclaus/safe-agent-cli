import { cpus, totalmem } from 'node:os';

// How much of the host a sandbox may use, from sbxMemory and sbxCpus. sbx
// fixes both at create time. A limit left unset is sbx's default: half of the
// host's memory (at most 32 GiB) and all of its CPUs.

export interface SandboxLimits {
  /** Whole MiB or GiB as `sbx create --memory` takes them, e.g. "512m" or "8g". */
  memory?: string | undefined;
  cpus?: number | undefined;
}

/** sbx refuses to create a sandbox with less. */
export const MIN_MEMORY_MIB = 512;

/** The MiB a memory limit stands for; undefined when it isn't a whole number followed by m or g. */
export function memoryMiB(memory: string): number | undefined {
  const match = /^([1-9]\d*)([mg])$/i.exec(memory);
  if (!match) return undefined;
  return Number(match[1]) * (match[2]?.toLowerCase() === 'g' ? 1024 : 1);
}

export function limitFlags({ memory, cpus: count }: SandboxLimits): string[] {
  return [
    ...(memory === undefined ? [] : ['--memory', memory]),
    ...(count === undefined ? [] : ['--cpus', String(count)]),
  ];
}

/** Throws when the host has less than a limit allows. Checked before anything starts, since sbx would refuse only once an outdated sandbox is already removed. */
export function assertLimitsFitHost(
  limits: SandboxLimits,
  host: { memoryMiB: number; cpus: number } = { memoryMiB: Math.floor(totalmem() / 1024 ** 2), cpus: cpus().length },
): void {
  if (limits.memory !== undefined && (memoryMiB(limits.memory) ?? 0) > host.memoryMiB) {
    throw new Error(`sbxMemory is ${limits.memory}, but this machine has only ${host.memoryMiB}m`);
  }
  if (limits.cpus !== undefined && limits.cpus > host.cpus) {
    throw new Error(`sbxCpus is ${limits.cpus}, but this machine has only ${host.cpus} CPUs`);
  }
}

/** How the limits a sandbox was created with differ from the wanted ones, one entry per limit. */
export function limitChanges(created: SandboxLimits, wanted: SandboxLimits): string[] {
  const mib = (memory: string | undefined) => (memory === undefined ? undefined : memoryMiB(memory));
  const show = (value: string | number | undefined) => value ?? "sbx's default";
  return [
    ...(mib(created.memory) === mib(wanted.memory) ? [] : [`memory ${show(created.memory)} → ${show(wanted.memory)}`]),
    ...(created.cpus === wanted.cpus ? [] : [`CPUs ${show(created.cpus)} → ${show(wanted.cpus)}`]),
  ];
}
