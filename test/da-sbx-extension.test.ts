import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  type SandboxSetupContext,
  setUpSandbox,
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

/** A fake `sbx` on PATH that records each call's arguments and stdin, and a fake host rtk; `body` runs with it. */
async function withFakeSbx<T>(body: (fake: { rtk: string; calls: () => { args: string[]; stdin: string }[] }) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'da-sbx-extension-test-'));
  const path = process.env['PATH'];
  try {
    writeFileSync(join(dir, 'rtk'), '#!/bin/sh\necho "rtk 1.4.0"\n');
    writeFileSync(
      join(dir, 'sbx'),
      '#!/bin/sh\n' +
        `n=$(ls '${dir}/calls' | wc -l)\n` +
        `printf '%s\\n' "$@" > '${dir}/calls/'$n.args\n` +
        `cat > '${dir}/calls/'$n.stdin\n` +
        'case "$*" in *sha256sum*) exit 1;; *"bin/rtk --version") echo "rtk 1.4.0";; esac\n',
    );
    chmodSync(join(dir, 'sbx'), 0o755);
    mkdirSync(join(dir, 'calls'));
    process.env['PATH'] = `${dir}:${path}`;
    const calls = () =>
      readdirSync(join(dir, 'calls'))
        .filter((f) => f.endsWith('.args'))
        .map((f) => Number(f.slice(0, -'.args'.length)))
        .sort((x, y) => x - y)
        .map((n) => ({
          args: readFileSync(join(dir, 'calls', `${n}.args`), 'utf8').trimEnd().split('\n'),
          stdin: readFileSync(join(dir, 'calls', `${n}.stdin`), 'utf8'),
        }));
    return await body({ rtk: join(dir, 'rtk'), calls });
  } finally {
    process.env['PATH'] = path;
    rmSync(dir, { recursive: true, force: true });
  }
}

const PLUGIN = '/home/agent/.claude/safe-agent-cli/rtk-plugin';

function context(lines: string[] = []): SandboxSetupContext & BeforeLaunchContext {
  return {
    sandboxName: 'sb',
    sandboxHome: '/home/agent',
    launchLog: [{ level: 'info', text: '[prepare] OK: fine' }],
    log: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(`WARN ${m}`),
  } as SandboxSetupContext & BeforeLaunchContext;
}

describe('sandboxSetup', () => {
  test('loads only the mod when rtk stays out', async () => {
    await withFakeSbx(async ({ calls }) => {
      expect(await setUpSandbox(context(), { kind: 'off' })).toEqual({
        settings: { env: { CLAUDE_CODE_PLUGIN_DIRS: LAUNCH_LOG_PLUGIN_DIR } },
      });
      expect(calls()).toEqual([]);
    });
  });

  test("installs the rtk plugin with the host's binary and loads it after the mod", async () => {
    await withFakeSbx(async ({ rtk, calls }) => {
      const lines: string[] = [];
      expect(await setUpSandbox(context(lines), { kind: 'ready', binary: rtk })).toEqual({
        settings: { env: { CLAUDE_CODE_PLUGIN_DIRS: `${LAUNCH_LOG_PLUGIN_DIR}:${PLUGIN}`, RTK_SUPPRESS_HOOK_WARNING: '1' } },
      });
      const args = calls().map((c) => c.args.join(' '));
      expect(args[0]).toStartWith('exec sb sh -c rm -rf "$1/hooks"');
      expect(args[0]).toEndWith(`sh ${PLUGIN}`);
      expect(args).toContain(`cp ${rtk} sb:${PLUGIN}/bin/rtk`);
      expect(args.some((a) => a.startsWith('cp ') && a.endsWith(`sb:${PLUGIN}/.claude-plugin/plugin.json`))).toBe(true);
      expect(lines).toContain(`OK: rtk: rtk 1.4.0 installed in ${PLUGIN}`);
    });
  });
});

test('the module satisfies the Extension contract', () => {
  const _: Extension = extension;
  expect(Object.keys(extension)).toContain('prepare');
});

describe('beforeLaunch', () => {
  test("writes claude-sbx's launch log where the mod reads it, and no rtk hook without rtk", async () => {
    await withFakeSbx(async ({ calls }) => {
      await setUpSandbox(context(), { kind: 'off' });
      await beforeLaunch(context());
      const all = calls();
      expect(all.map((c) => c.args.slice(0, 3))).toEqual([['exec', 'sb', 'sh'], ['exec', '-i', 'sb']]);
      const write = all.at(-1)!;
      expect(write.args).toContain('/home/agent/.claude/safe-agent-cli/launch-log.json');
      expect(JSON.parse(write.stdin)).toEqual({
        version: 1,
        consumed: false,
        entries: [{ level: 'ok', text: 'OK: [prepare] fine' }],
      });
    });
  });

  test("writes the rtk hook into the sandbox's settings.json after sandboxSetup installed rtk", async () => {
    await withFakeSbx(async ({ rtk, calls }) => {
      await setUpSandbox(context(), { kind: 'ready', binary: rtk });
      await beforeLaunch(context());
      const settingsWrite = calls().find((c) => c.args.includes('/home/agent/.claude/settings.json') && c.args.includes('-i'));
      expect(JSON.parse(settingsWrite!.stdin)).toEqual({
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `"${PLUGIN}/bin/rtk" hook claude` }] }] },
      });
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
