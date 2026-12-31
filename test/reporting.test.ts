import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { wantsLiveProgress } from '../src/reporting/display.js';
import { type LaunchEvent, reportLine, runStages, setDisplay, stage, step, withTerminal } from '../src/reporting/events.js';
import { type FrameMode, ProgressModel } from '../src/reporting/live-progress.js';
import { fileSink, plainSink } from '../src/reporting/plain.js';

describe('events', () => {
  let shown: LaunchEvent[] = [];
  const types = () => shown.map((e) => e.type);

  beforeEach(() => {
    shown = [];
    setDisplay({ handle: (event) => void shown.push(event) });
  });
  afterEach(() => setDisplay(plainSink()));

  test('runStages announces the plan and stops at the first failure', async () => {
    const run = runStages([
      { name: 'a', run: () => step('one', async () => {}) },
      { name: 'b', run: () => Promise.reject(new Error('boom')) },
      { name: 'c', run: async () => {} },
    ]);
    await expect(run).rejects.toThrow('boom');
    expect(shown[0]).toEqual({ type: 'plan', stages: ['a', 'b', 'c'] });
    expect(types()).toEqual(['plan', 'stage-start', 'step-start', 'step-end', 'stage-end', 'stage-start', 'stage-end']);
    expect(shown.at(-1)).toMatchObject({ stage: 'b', outcome: 'failed' });
  });

  test('withTerminal holds back what steps beside the prompt report, and no duration counts the wait', async () => {
    const answered = Promise.withResolvers<string>();
    await stage('setup', async () => {
      const prompt = withTerminal(() => answered.promise);
      await step('beside', async () => reportLine('info', 'from beside'));
      await expect(withTerminal(async () => 'second')).rejects.toThrow('another prompt is still open');
      expect(types()).toEqual(['stage-start', 'suspend']);
      await Bun.sleep(60);
      answered.resolve('yes');
      expect(await prompt).toBe('yes');
    });
    expect(types()).toEqual(['stage-start', 'suspend', 'step-start', 'line', 'step-end', 'resume', 'stage-end']);
    expect((shown.at(-1) as { ms: number }).ms).toBeLessThan(50);
  });
});

describe('ProgressModel', () => {
  function frame(events: LaunchEvent[], mode: FrameMode = 'live', rows = 50): string[] {
    const model = new ProgressModel(() => 0);
    for (const event of events) model.handle(event);
    return model.frame(mode, { columns: 60, rows }).map((l) => stripVTControlCharacters(l).trimEnd());
  }
  const stepDone = (stageName: string, name: string): LaunchEvent[] => [
    { type: 'step-start', path: [stageName, name] },
    { type: 'step-end', path: [stageName, name], outcome: 'done', ms: 100 },
  ];

  test('a warning marks its step; it is cut to the width while drawing and whole in the frame that stays', () => {
    const text = `${'long '.repeat(20)}end\nrun: sbx skills import --force`;
    const events: LaunchEvent[] = [
      { type: 'plan', stages: ['host', 'next'] },
      { type: 'stage-start', stage: 'host' },
      { type: 'step-start', path: ['host', 'skills'] },
      { type: 'line', path: ['host', 'skills'], level: 'warning', text },
      { type: 'step-end', path: ['host', 'skills'], outcome: 'done', ms: 400 },
    ];
    const live = frame(events);
    expect(live).toContainEqual(expect.stringMatching(/^ {2}! skills {2}1 warning ↓ +0\.4s$/));
    expect(live.every((l) => l.length < 60)).toBe(true);
    const final = frame(events, 'final');
    expect(final).toContainEqual(expect.stringMatching(/^ {3}host\/skills {2}long .*end$/));
    expect(final.at(-1)).toMatch(/^ +run: sbx skills import --force$/);
  });

  test('a failure names the step and skips the stages that never ran', () => {
    expect(
      frame([
        { type: 'plan', stages: ['probe', 'setup'] },
        { type: 'stage-start', stage: 'probe' },
        { type: 'step-start', path: ['probe', 'build'] },
        { type: 'step-end', path: ['probe', 'build'], outcome: 'failed', ms: 1200 },
        { type: 'stage-end', stage: 'probe', outcome: 'failed', ms: 1300, silent: false },
        { type: 'fatal' },
      ], 'final'),
    ).toEqual([expect.stringMatching(/^✗ probe {2}failed in build +1\.3s$/), expect.stringMatching(/^ {2}✗ build +1\.2s$/), '– setup  skipped']);
  });

  test('on a short terminal finished steps fold first, then output, then pending stages', () => {
    const output = [1, 2, 3, 4].map((i): LaunchEvent => ({ type: 'output', path: ['setup', 'slow'], text: `out ${i}` }));
    expect(
      frame([
        { type: 'plan', stages: ['setup', 'p1', 'p2', 'p3'] },
        { type: 'stage-start', stage: 'setup' },
        ...['a', 'b', 'c'].flatMap((name) => stepDone('setup', name)),
        { type: 'step-start', path: ['setup', 'slow'] },
        ...output,
      ], 'live', 7),
    ).toEqual([
      expect.stringMatching(/^. setup {2}3\/4 done/),
      '  ✓ 3 more done',
      expect.stringMatching(/^ {2}. slow/),
      '    out 4',
      '· 3 more: p1, p2, p3',
    ]);
  });
});

test('the log file holds the labeled lines without colors and starts afresh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reporting-test-'));
  try {
    const path = join(dir, 'launches', 'x.log');
    for (const text of ['old', '\x1b[1mhello\x1b[0m']) {
      const sink = fileSink(path);
      sink.handle({ type: 'line', path: ['setup'], level: 'ok', text });
      sink.handle({ type: 'output', path: ['setup'], text: '#5 RUN apt-get' });
      sink.close?.();
    }
    expect(readFileSync(path, 'utf8')).toBe('OK: [setup] hello\n#5 RUN apt-get\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live progress only on a terminal that redraws, and not when turned off', () => {
  expect(wantsLiveProgress({}, true)).toBe(true);
  expect(wantsLiveProgress({}, false)).toBe(false);
  for (const env of [{ NO_COLOR: '1' }, { TERM: 'dumb' }, { SAFE_AGENT_CLI_PLAIN_LOG: '1' }]) {
    expect(wantsLiveProgress(env, true)).toBe(false);
  }
});
