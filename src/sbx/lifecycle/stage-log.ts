import chalk from 'chalk';
import { AsyncLocalStorage } from 'node:async_hooks';
import { log } from '../../launch-log.js';

// The lifecycle runs in stages (probe, provision, wake, setup, commit,
// launch), and the setup stage runs its steps at once, so their lines
// interleave. Every line therefore carries `[stage/step]` after its level
// prefix, which keeps the prefix first for the launch log's classification
// (see levelOfLine). The names travel in an AsyncLocalStorage context: a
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

export function ok(message: string): void {
  log(`${chalk.bold.green('OK:')} ${contextTag()}${message}`);
}

export function info(message: string): void {
  log(`${chalk.bold('INFO:')} ${contextTag()}${message}`);
}

export function warn(message: string): void {
  log(`${chalk.bold.yellow('WARNING:')} ${contextTag()}${message}`);
}

export function skip(message: string): void {
  log(`${chalk.bold.yellow('SKIP:')} ${contextTag()}${message}`);
}

export function progress(message: string): void {
  log(`${chalk.bold.cyan('>>')} ${contextTag()}${message}`);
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
  progress(`running at once: ${steps.map(([name]) => name).join(', ')}`);
  const results = await Promise.allSettled(steps.map(([name, body]) => step(name, body)));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}
