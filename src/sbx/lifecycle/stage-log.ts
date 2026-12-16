import { AsyncLocalStorage } from 'node:async_hooks';
import { type LaunchLogLevel, log } from '../../launch-log.js';

// The lifecycle runs in stages (probe, provision, wake, setup, commit,
// launch), and the setup stage runs its steps at once, so their lines
// interleave. Every line therefore carries `[stage/step]` after its level
// label. The names travel in an AsyncLocalStorage context: a
// helper three calls deep logs under the step that awaited it.

interface LogContext {
  stage: string;
  step?: string;
}

const context = new AsyncLocalStorage<LogContext>();

/** `[stage/step] ` for the current context, or nothing outside a stage. */
export function contextTag(ctx: LogContext | undefined = context.getStore()): string {
  if (!ctx) return '';
  return `[${ctx.step ? `${ctx.stage}/${ctx.step}` : ctx.stage}] `;
}

/** Logs at `level`, with the context tag in front of every line of `message`; a `Log` for shared code. */
export function tagged(level: LaunchLogLevel, message: string): void {
  const tag = contextTag();
  log(level, message.split('\n').map((line) => `${tag}${line}`).join('\n'));
}

export function ok(message: string): void {
  tagged('ok', message);
}

export function info(message: string): void {
  tagged('info', message);
}

export function warn(message: string): void {
  tagged('warning', message);
}

export function skip(message: string): void {
  tagged('skip', message);
}

function seconds(start: number): string {
  return `${((performance.now() - start) / 1000).toFixed(1)}s`;
}

/** Runs `body` with every line it logs tagged `[name]`, closed by its duration (unless `close: false`, for the launch stage, which returns only once Claude has exited). */
export function stage<T>(name: string, body: () => Promise<T>, options: { close?: boolean } = {}): Promise<T> {
  return context.run({ stage: name }, async () => {
    const start = performance.now();
    let outcome = 'done';
    try {
      return await body();
    } catch (e) {
      outcome = 'failed';
      throw e;
    } finally {
      if (options.close !== false) info(`${outcome} in ${seconds(start)}`);
    }
  });
}

/** Runs one step of the current stage, closed by its duration: with steps running at once, that line tells when each one ended. */
export function step(name: string, body: () => Promise<void>): Promise<void> {
  const current = context.getStore();
  const next: LogContext = current
    ? { stage: current.stage, step: current.step ? `${current.step}/${name}` : name }
    : { stage: name };
  return context.run(next, async () => {
    const start = performance.now();
    let outcome = 'done';
    try {
      await body();
    } catch (e) {
      outcome = 'failed';
      throw e;
    } finally {
      info(`${outcome} in ${seconds(start)}`);
    }
  });
}

/** Runs the steps at once, announced in one line. Every step finishes before the first failure is rethrown, so none is left half done. */
export async function runSteps(steps: ReadonlyArray<readonly [name: string, body: () => Promise<void>]>): Promise<void> {
  info(`running at once: ${steps.map(([name]) => name).join(', ')}`);
  const results = await Promise.allSettled(steps.map(([name, body]) => step(name, body)));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}
