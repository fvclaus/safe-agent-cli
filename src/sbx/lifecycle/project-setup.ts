import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { step } from '../../reporting/events.js';
import type { ResolvedProject } from './project.js';
import { info, warn } from './stage-log.js';

// A project can bring its own sandbox setup and network hosts in
// `<project>/sbx/sbx.setup.ts`. The contract is claude-sbx's (the launcher of
// https://github.com/Developer-Akademie-GmbH/infrastructure, sbx/src/project-setup.ts),
// so one file serves both launchers, except that `ensurePlaywrightMcp` is
// missing here and `runDefault` does nothing.
//
// The module runs on the host with the user's rights, unasked, and an agent
// that can write to the project can change it.

export interface SandboxContext {
  sandboxName: string;
  /** The project root on the host. */
  projectRoot: string;
  /** The project root inside the sandbox, for `sbx exec` scripts: the same path, since sbx keeps it. */
  sandboxProjectRoot: string;
  /** Whether the image is built from the project's own sbx/Dockerfile. */
  perProject: boolean;
  /** Whether the image is, or builds on, `safe-agent-cli/default`. */
  onSharedImage: boolean;
  /** Logs an `INFO:` line tagged with the current stage and step. Use it instead of console.log, which breaks the live progress. */
  log: (message: string) => void;
  /** Logs a `WARNING:` line, tagged the same way. */
  warn: (message: string) => void;
  /** Runs `body` as a step nested under the project setup, closed by its duration. Steps may run at once. */
  step: (name: string, body: () => Promise<void>) => Promise<void>;
}

export interface ProjectSetup {
  /**
   * Runs in the setup stage of every launch and of `shell`, beside the launcher's own steps, none of which is
   * guaranteed to have finished. Must return a Promise and must not hold the event loop (execFileSync, spawnSync):
   * that stalls the steps beside it.
   */
  sandboxSetup?: (ctx: SandboxContext, runDefault: () => Promise<void>) => Promise<void>;
  /** Hosts to add to sbx's machine-wide network policy. */
  networkAllow?: () => string[] | Promise<string[]>;
}

/** The project's setup module, or an empty one when it has none. */
export async function loadProjectSetup(projectRoot: string): Promise<ProjectSetup> {
  const path = join(projectRoot, 'sbx', 'sbx.setup.ts');
  if (!existsSync(path)) return {};
  info(`using the project's setup ${path}`);
  return (await import(pathToFileURL(path).href)) as ProjectSetup;
}

export function setupContext(project: ResolvedProject): SandboxContext {
  return {
    sandboxName: project.sandboxName,
    projectRoot: project.projectRoot,
    sandboxProjectRoot: project.projectRoot,
    perProject: project.tier === 'project',
    onSharedImage: project.onDefaultImage,
    log: info,
    warn,
    step,
  };
}

/** Longer than this, synchronous work starves the steps running beside the setup, and their timeouts fire before the answers that arrived meanwhile are read. */
const MAX_STALL_MS = 1000;

/** Runs the project's setup. Throws when it returns no Promise or holds the event loop for `maxStallMs`. */
export async function runProjectSetup(
  { sandboxSetup }: ProjectSetup,
  ctx: SandboxContext,
  maxStallMs: number = MAX_STALL_MS,
): Promise<void> {
  if (!sandboxSetup) return;
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  // Bun measures a stall only after the first sampling interval.
  await Bun.sleep(20);
  try {
    const result: unknown = sandboxSetup(ctx, async () => {});
    if (!(result instanceof Promise)) {
      throw new Error("the project's sandboxSetup must return a Promise (declare it async and await its work)");
    }
    await result;
  } finally {
    delay.disable();
  }
  const stallMs = delay.max / 1e6;
  if (stallMs >= maxStallMs) {
    throw new Error(
      `the project's sandboxSetup held the launcher's event loop for ${(stallMs / 1000).toFixed(1)}s with synchronous ` +
        'calls (execFileSync, spawnSync, …), which stalls the steps running beside it; await Bun.$ or child_process.spawn instead',
    );
  }
}
