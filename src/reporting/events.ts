import { AsyncLocalStorage } from 'node:async_hooks';
import { plainSink } from './plain.js';

// What a launch does is reported as events: a stage or step starts or ends, a
// line, a subprocess's output, a prompt taking the terminal. What becomes of
// them is up to the sinks: one display in charge of the terminal (plain lines,
// or the live progress of ./live-progress.ts) and any number of others (the
// copy for the launch-log mod, the log file). The code doing the work knows
// none of them.
//
// The stage and step names travel in an AsyncLocalStorage context, so a helper
// three calls deep reports under the step that awaited it.

export type LaunchLogLevel = 'ok' | 'info' | 'warning' | 'error' | 'skip';
export type Outcome = 'done' | 'failed';

/** `path` is the stage, then the nested steps, e.g. ['setup', 'project setup']; empty outside every stage. */
export type LaunchEvent =
  | { type: 'plan'; stages: string[] }
  | { type: 'stage-start'; stage: string }
  | { type: 'stage-end'; stage: string; outcome: Outcome; ms: number; silent: boolean }
  | { type: 'step-start'; path: string[] }
  | { type: 'step-end'; path: string[]; outcome: Outcome; ms: number }
  | { type: 'line'; path: string[]; level: LaunchLogLevel; text: string }
  | { type: 'output'; path: string[]; text: string }
  | { type: 'suspend'; reason: 'prompt' | 'handover' }
  /** `waitedMs`: how long a prompt inside `path` waited for the user, which no duration counts; 0 after a handover. */
  | { type: 'resume'; reason: 'prompt' | 'handover'; path: string[]; waitedMs: number }
  /** The launch failed; the `error` lines saying why follow. */
  | { type: 'fatal' }
  | { type: 'log-file'; path: string };

export interface Sink {
  handle(event: LaunchEvent): void;
  /** Called when the sink is replaced and when the process ends, possibly twice. */
  close?(): void;
}

/** Times a stage or step, leaving out the time its prompts waited for the user. */
class Clock {
  private readonly startedAt = performance.now();
  private waitedMs = 0;

  exclude(ms: number): void {
    this.waitedMs += ms;
  }

  elapsed(): number {
    return performance.now() - this.startedAt - this.waitedMs;
  }
}

interface Context {
  path: string[];
  /** The clocks of the stage and of every step `path` lies in. */
  clocks: Clock[];
}

const context = new AsyncLocalStorage<Context>();

function currentContext(): Context {
  return context.getStore() ?? { path: [], clocks: [] };
}

let display: Sink = plainSink();
const otherSinks: Sink[] = [];

/** What the display has yet to show, while a prompt has the terminal to itself. */
let held: LaunchEvent[] | undefined;

function emit(event: LaunchEvent): void {
  if (held) held.push(event);
  else display.handle(event);
  for (const sink of otherSinks) sink.handle(event);
}

function releaseHeld(): void {
  const events = held ?? [];
  held = undefined;
  for (const event of events) display.handle(event);
}

/** Puts `sink` in charge of the terminal. */
export function setDisplay(sink: Sink): void {
  display.close?.();
  display = sink;
}

/** Adds a sink, which receives every event from now on. */
export function addSink(sink: Sink): void {
  otherSinks.push(sink);
}

/** Lets every sink finish; the live progress leaves its last frame on screen. */
export function closeReporting(): void {
  releaseHeld();
  display.close?.();
  for (const sink of otherSinks) sink.close?.();
}

/** Reports a line, or several, under the current stage and step. */
export function reportLine(level: LaunchLogLevel, text: string): void {
  emit({ type: 'line', path: currentContext().path, level, text });
}

/** Reports one line of a subprocess's output under the current stage and step. */
export function reportOutput(text: string): void {
  emit({ type: 'output', path: currentContext().path, text });
}

export function reportFatal(): void {
  emit({ type: 'fatal' });
}

/** Tells the sinks where the log file is, so that they can point to it. */
export function reportLogFile(path: string): void {
  emit({ type: 'log-file', path });
}

/** Runs `body` with everything it reports under the stage `name`, closed by its duration unless `close` is false (the launch stage, which ends only once Claude has exited). */
export function stage<T>(name: string, body: () => Promise<T>, options: { close?: boolean } = {}): Promise<T> {
  const clock = new Clock();
  return context.run({ path: [name], clocks: [clock] }, async () => {
    emit({ type: 'stage-start', stage: name });
    let outcome: Outcome = 'done';
    try {
      return await body();
    } catch (e) {
      outcome = 'failed';
      throw e;
    } finally {
      emit({ type: 'stage-end', stage: name, outcome, ms: clock.elapsed(), silent: options.close === false });
    }
  });
}

export interface StageDef {
  name: string;
  run: () => Promise<void>;
  close?: boolean;
}

/** Announces the stages as the plan, then runs them in order: one list drives both, so the plan shown is what runs. */
export async function runStages(stages: readonly StageDef[]): Promise<void> {
  emit({ type: 'plan', stages: stages.map((s) => s.name) });
  for (const s of stages) await stage(s.name, s.run, { close: s.close ?? true });
}

/** Runs `body` as a step of the current stage or step, closed by its duration. Steps may run at once. */
export function step<T>(name: string, body: () => Promise<T>): Promise<T> {
  const outer = currentContext();
  const path = [...outer.path, name];
  const clock = new Clock();
  return context.run({ path, clocks: [...outer.clocks, clock] }, async () => {
    emit({ type: 'step-start', path });
    let outcome: Outcome = 'done';
    try {
      return await body();
    } catch (e) {
      outcome = 'failed';
      throw e;
    } finally {
      emit({ type: 'step-end', path, outcome, ms: clock.elapsed() });
    }
  });
}

/** Runs the steps at once, announced in one line. Every step finishes before the first failure is rethrown, so none is left half done. */
export async function runSteps(steps: ReadonlyArray<readonly [name: string, body: () => Promise<void>]>): Promise<void> {
  reportLine('info', `running at once: ${steps.map(([name]) => name).join(', ')}`);
  const results = await Promise.allSettled(steps.map(([name, body]) => step(name, body)));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}

async function suspended<T>(reason: 'prompt' | 'handover', body: () => T | Promise<T>): Promise<T> {
  const { path, clocks } = currentContext();
  emit({ type: 'suspend', reason });
  const start = performance.now();
  try {
    return await body();
  } finally {
    const waitedMs = reason === 'prompt' ? performance.now() - start : 0;
    for (const clock of clocks) clock.exclude(waitedMs);
    emit({ type: 'resume', reason, path, waitedMs });
  }
}

/**
 * Runs `body`, which shows one prompt and returns once it is gone, with the terminal to itself: what is reported
 * meanwhile, also by steps running beside it, reaches the display only afterwards. One prompt at a time.
 */
export function withTerminal<T>(body: () => Promise<T>): Promise<T> {
  if (held) return Promise.reject(new Error('another prompt is still open: only one can have the terminal at a time'));
  return suspended('prompt', async () => {
    held = [];
    try {
      return await body();
    } finally {
      releaseHeld();
    }
  });
}

/** Runs `body`, which hands the terminal to another program (Claude, a shell). */
export function handOver<T>(body: () => T | Promise<T>): Promise<T> {
  return suspended('handover', body);
}
