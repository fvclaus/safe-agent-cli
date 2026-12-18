import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorWithFixCommands, LAUNCH_LOG_PLUGIN_DIR, LAUNCH_LOG_PLUGIN_FILES } from '../src/launch-log.js';
import * as extension from '../src/sbx/da-sbx-extension.js';
import {
  beforeLaunch,
  extensionLog,
  type BeforeLaunchContext,
  type Extension,
  launchLogEntry,
  filesToCopy,
  launchLogPluginFiles,
  sandboxSetup,
  type SandboxSetupContext,
  withFixCommandsInMessage,
} from '../src/sbx/da-sbx-extension.js';

describe('extensionLog', () => {
  test('warnings go through warn, other levels through log with their label, one call per line', () => {
    const calls: string[] = [];
    const log = extensionLog({ log: (m) => calls.push(`log ${m}`), warn: (m) => calls.push(`warn ${m}`) });
    log('ok', 'a\n\nb');
    log('info', 'c');
    log('skip', 'd');
    log('warning', 'e\nf');
    log('error', 'g');
    expect(calls).toEqual(['log OK: a', 'log OK: b', 'log c', 'log SKIP: d', 'warn e', 'warn f', 'log ERROR: g']);
  });
});

describe('launchLogEntry', () => {
  test('a label after the prefix becomes the level, in front of the prefix', () => {
    expect(launchLogEntry({ level: 'info', text: '[prepare] OK: settings valid' })).toEqual({
      level: 'ok',
      text: 'OK: [prepare] settings valid',
    });
    expect(launchLogEntry({ level: 'warning', text: '[setup/extension setup] WARNING: drift' })).toEqual({
      level: 'warning',
      text: 'WARNING: [setup/extension setup] drift',
    });
  });

  test("claude-sbx's own lines keep their level", () => {
    expect(launchLogEntry({ level: 'info', text: '[wake] done in 1.2s' })).toEqual({
      level: 'info',
      text: 'INFO: [wake] done in 1.2s',
    });
    expect(launchLogEntry({ level: 'warning', text: 'no prefix' })).toEqual({ level: 'warning', text: 'WARNING: no prefix' });
  });
});

describe('filesToCopy', () => {
  const base = { projectRoot: '/home/u/proj', cloneMode: false };
  const mounts = [
    { hostPath: '/home/u/.claude/rules', sandboxPath: '/home/u/.claude/rules', readOnly: true },
    { hostPath: '/home/u/elsewhere', sandboxPath: '/mnt/elsewhere', readOnly: true },
  ];
  const run = (files: string[], ctx: Parameters<typeof filesToCopy>[1]) => {
    const lines: string[] = [];
    const copies = filesToCopy(files, ctx, (level, msg) => lines.push(`${level} ${msg}`));
    return { copies, lines };
  };

  test('keeps files outside every mount, once each', () => {
    expect(run(['/home/u/secrets/env', '/home/u/secrets/env'], { ...base, mounts }).copies).toEqual(['/home/u/secrets/env']);
  });

  test('leaves out files a mount already holds at their host path, the mounted project included', () => {
    const { copies, lines } = run(['/home/u/.claude/rules/r.md', '/home/u/proj/tool/plugin.json'], { ...base, mounts: [mounts[0]!] });
    expect(copies).toEqual([]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toStartWith('skip not copying /home/u/.claude/rules/r.md');
  });

  test('stops on a file a mount holds at another path', () => {
    expect(() => run(['/home/u/elsewhere/f'], { ...base, mounts })).toThrow('at /mnt/elsewhere');
  });

  test('in clone mode, files inside the project are copied into the clone', () => {
    const cloneMounts = [{ hostPath: '/home/u/proj', sandboxPath: '/run/sandbox/source', readOnly: true }];
    expect(run(['/home/u/proj/CLAUDE.local.md'], { projectRoot: '/home/u/proj', cloneMode: true, mounts: cloneMounts }).copies)
      .toEqual(['/home/u/proj/CLAUDE.local.md']);
  });
});

describe('launchLogPluginFiles', () => {
  test("every file of the mod, at its host path", () => {
    expect(launchLogPluginFiles()).toEqual(LAUNCH_LOG_PLUGIN_FILES.map((f) => join(LAUNCH_LOG_PLUGIN_DIR, f)));
  });
});

describe('sandboxSetup', () => {
  test('loads the mod through CLAUDE_CODE_PLUGIN_DIRS', async () => {
    expect(await sandboxSetup({} as SandboxSetupContext)).toEqual({
      settings: { env: { CLAUDE_CODE_PLUGIN_DIRS: LAUNCH_LOG_PLUGIN_DIR } },
    });
  });
});

test('the module satisfies the Extension contract', () => {
  const _: Extension = extension;
  expect(Object.keys(extension)).toContain('prepare');
});

describe('beforeLaunch', () => {
  async function run(): Promise<{ args: string; stdin: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'da-sbx-extension-test-'));
    const path = process.env['PATH'];
    try {
      writeFileSync(join(dir, 'sbx'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\ncat > '${dir}/stdin'\n`);
      chmodSync(join(dir, 'sbx'), 0o755);
      process.env['PATH'] = `${dir}:${path}`;
      await beforeLaunch({
        sandboxName: 'sb',
        sandboxHome: '/home/agent',
        launchLog: [{ level: 'info', text: '[prepare] OK: fine' }],
      } as BeforeLaunchContext);
      return { args: readFileSync(join(dir, 'args'), 'utf8'), stdin: readFileSync(join(dir, 'stdin'), 'utf8') };
    } finally {
      process.env['PATH'] = path;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("writes claude-sbx's launch log where the mod reads it", async () => {
    const result = await run();
    expect(result.args.split('\n').slice(0, 3)).toEqual(['exec', '-i', 'sb']);
    expect(result.args).toContain('/home/agent/.claude/safe-agent-cli/launch-log.json');
    expect(JSON.parse(result.stdin)).toEqual({
      version: 1,
      consumed: false,
      entries: [{ level: 'ok', text: 'OK: [prepare] fine' }],
    });
  });
});

describe('withFixCommandsInMessage', () => {
  test('appends the fix commands to the message, indented', () => {
    const e = withFixCommandsInMessage(new ErrorWithFixCommands('configure GitHub access with:', ['sbx secret set github']));
    expect((e as Error).message).toBe('configure GitHub access with:\n  sbx secret set github');
  });

  test('leaves other errors alone', () => {
    const e = new Error('x');
    expect(withFixCommandsInMessage(e)).toBe(e);
  });
});
