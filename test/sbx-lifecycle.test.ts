import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../src/commands/sbx-claude-code.js';
import { launchLogEntries, resetLaunchLog } from '../src/launch-log.js';
import { hostPorts } from '../src/host-ports.js';
import { resolveHomeCopies } from '../src/sbx/lifecycle/copy.js';
import { staleReasons } from '../src/sbx/lifecycle/lifecycle.js';
import { shareClipboard } from '../src/sbx/lifecycle/clipboard.js';
import { parseInspect } from '../src/sbx/lifecycle/kits.js';
import { assertLimitsFitHost } from '../src/sbx/lifecycle/limits.js';
import { baseImages } from '../src/sbx/lifecycle/template.js';
import { readFileSync } from 'node:fs';
import { DEFAULT_DOCKERFILE, DEFAULT_IMAGE, resolveDockerfile, sandboxNameFor } from '../src/sbx/lifecycle/project.js';
import { recreateKey } from '../src/sbx/lifecycle/recreate-prompt.js';
import { runSteps, stage, step } from '../src/reporting/events.js';
import { ok, warn } from '../src/sbx/lifecycle/stage-log.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-lifecycle-'));
  dirs.push(dir);
  return dir;
}

describe('hostPorts', () => {
  test('gives every account its own block of three ports', () => {
    expect(hostPorts(1004)).toEqual({ hub: 23012, voice: 23013, relay: 23014 });
    const next = hostPorts(1005);
    expect(next.hub).toBe(hostPorts(1004).relay + 1);
  });
});

describe('sandboxNameFor', () => {
  test('names the sandbox after the folder plus a hash of the full path', () => {
    const name = sandboxNameFor('/home/me/workspace/My App');
    expect(name).toMatch(/^claude-my-app-[0-9a-f]{6}$/);
    expect(sandboxNameFor('/other/place/My App')).not.toBe(name);
  });

  test('stays within sbx limits for long folder names, with the longest --name whole at its end', () => {
    const folder = `/x/${'a'.repeat(100)}`;
    expect(sandboxNameFor(folder)).toMatch(/^claude-a{48}-[0-9a-f]{6}$/);
    const suffix = 'n'.repeat(32);
    const name = sandboxNameFor(folder, suffix);
    expect(name).toHaveLength(63);
    expect(name).toEndWith(`--${suffix}`);
  });
});

describe('resolveDockerfile', () => {
  test("the project's own sbx/Dockerfile wins", () => {
    const root = tempDir();
    mkdirSync(join(root, 'sbx'));
    writeFileSync(join(root, 'sbx', 'Dockerfile'), 'FROM safe-agent-cli/default:latest\n');
    const user = join(tempDir(), 'Dockerfile');
    writeFileSync(user, 'FROM x\n');
    const resolved = resolveDockerfile(root, user);
    expect(resolved.tier).toBe('project');
    expect(resolved.image).toMatch(/^safe-agent-cli\/project-[0-9a-f]{8}:latest$/);
  });

  test("then the user's sbxDockerfile, with ~ expanded", () => {
    const home = tempDir();
    writeFileSync(join(home, 'Dockerfile'), 'FROM x\n');
    const resolved = resolveDockerfile(tempDir(), '~/Dockerfile', home);
    expect(resolved).toMatchObject({ tier: 'user', dockerfile: join(home, 'Dockerfile') });
  });

  test('a missing sbxDockerfile is an error', () => {
    expect(() => resolveDockerfile(tempDir(), '/nonexistent/Dockerfile')).toThrow('does not exist');
  });

  test('otherwise the built-in default', () => {
    expect(resolveDockerfile(tempDir(), undefined)).toEqual({ tier: 'default', dockerfile: DEFAULT_DOCKERFILE, image: DEFAULT_IMAGE });
  });
});

describe('staleReasons', () => {
  const mounts = ['/p', '/h/.claude/hooks:ro'];
  const kits = ['docker.io/sbx/claude:1', 'docker.io/sbx/git-identity:2.0.0'];

  test('a missing record is a reason', () => {
    expect(staleReasons(undefined, { dockerfileHash: 'a', mounts }, kits)).toHaveLength(1);
  });

  test('names a changed image and each added or removed mount', () => {
    const reasons = staleReasons({ dockerfileHash: 'a', mounts }, { dockerfileHash: 'b', mounts: ['/p', '/h/shared/hooks:ro'] }, kits);
    expect(reasons).toHaveLength(2);
    expect(reasons[1]).toContain('+/h/shared/hooks:ro');
    expect(reasons[1]).toContain('-/h/.claude/hooks:ro');
  });

  test('a missing kit is a reason, with or without a record', () => {
    const lacking = ['docker.io/sbx/claude:1'];
    expect(staleReasons({ dockerfileHash: 'a', mounts }, { dockerfileHash: 'a', mounts }, lacking)[0]).toContain('sbx/git-identity');
    expect(staleReasons(undefined, { dockerfileHash: 'a', mounts }, lacking)).toHaveLength(2);
  });
});

describe('shareClipboard', () => {
  test('turns both settings on, and touches nothing when disabled', async () => {
    const calls: string[] = [];
    const run = async (cmd: readonly string[]) => {
      calls.push(cmd.join(' '));
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    await shareClipboard(false, run);
    expect(calls).toEqual([]);
    await shareClipboard(true, run);
    expect(calls).toEqual(['sbx settings set clipboard.imagePaste true', 'sbx settings set clipboard.textCopy true']);
  });

  test('a refused setting does not stop the launch', async () => {
    await shareClipboard(true, async () => ({ exitCode: 1, stdout: '', stderr: 'denied by administrator' }));
  });
});

describe('sandbox limits', () => {
  const spec = { dockerfileHash: 'a', mounts: ['/p'] };
  const kits = ['sbx/git-identity:1.0.0'];

  test('setting, changing or dropping one makes the sandbox outdated', () => {
    expect(staleReasons(spec, { ...spec, memory: '8g' }, kits)[0]).toContain("memory sbx's default → 8g");
    expect(staleReasons({ ...spec, cpus: 4 }, { ...spec, cpus: 6 }, kits)[0]).toContain('CPUs 4 → 6');
    expect(staleReasons({ ...spec, memory: '8g', cpus: 4 }, spec, kits)).toHaveLength(1);
  });

  test('more than the host has is an error', () => {
    const host = { memoryMiB: 16000, cpus: 8 };
    expect(() => assertLimitsFitHost({ memory: '15g', cpus: 8 }, host)).not.toThrow();
    expect(() => assertLimitsFitHost({}, host)).not.toThrow();
    expect(() => assertLimitsFitHost({ memory: '16g' }, host)).toThrow('sbxMemory is 16g');
    expect(() => assertLimitsFitHost({ cpus: 9 }, host)).toThrow('sbxCpus is 9');
  });
});

describe('parseInspect', () => {
  test('reads the kits, tells "none listed" from "no kits", and recognises a clone', () => {
    expect(parseInspect('{"kits":["sbx/claude:1"]}')).toEqual({ kits: ['sbx/claude:1'], clone: false });
    expect(parseInspect('{"kits":[],"source_repo_dir":"/p"}')).toEqual({ kits: [], clone: true });
    expect(parseInspect('{"state":"running"}')).toBeUndefined();
    expect(parseInspect('not json')).toBeUndefined();
  });
});

describe('resolveHomeCopies', () => {
  test('resolves a file below the home folder, following a symlink to the real file', () => {
    const home = tempDir();
    mkdirSync(join(home, 'real'));
    writeFileSync(join(home, 'real', 'statusline.ts'), '');
    symlinkSync(join(home, 'real', 'statusline.ts'), join(home, 'link.ts'));
    expect(resolveHomeCopies(['~/link.ts'], home)).toEqual([{ rel: 'link.ts', hostPath: join(home, 'real', 'statusline.ts') }]);
  });

  test('rejects a missing file, a folder and a path leaving the home folder', () => {
    const home = tempDir();
    mkdirSync(join(home, 'dir'));
    expect(() => resolveHomeCopies(['~/missing'], home)).toThrow('does not exist');
    expect(() => resolveHomeCopies(['~/dir'], home)).toThrow('folder');
    expect(() => resolveHomeCopies(['~/../etc/passwd'], home)).toThrow('inside the home folder');
  });
});

describe('recreateKey', () => {
  test('only y recreates; n keeps; Esc and Ctrl+C abort; Enter does nothing', () => {
    expect(recreateKey('y', {})).toBe('recreate');
    expect(recreateKey('n', {})).toBe('keep');
    expect(recreateKey('', { escape: true })).toBe('abort');
    expect(recreateKey('c', { ctrl: true })).toBe('abort');
    expect(recreateKey('', { return: true })).toBeUndefined();
  });
});

describe('parseArgs', () => {
  test('launches by default and passes everything after -- to claude', () => {
    expect(parseArgs(['--skip-update', '--', '--continue', '--', 'x'])).toEqual({
      command: 'launch',
      skipSettingsSchema: false,
      skipUpdate: true,
      clone: false,
      claudeArgs: ['--continue', '--', 'x'],
    });
  });

  test('shell is a subcommand only in first position', () => {
    expect(parseArgs(['shell', '--skip-settings-schema'])).toMatchObject({ command: 'shell', skipSettingsSchema: true });
    expect(() => parseArgs(['--skip-update', 'shell'])).toThrow('unrecognized argument: shell');
  });

  test('rejects unknown switches', () => {
    expect(() => parseArgs(['--voice'])).toThrow('unrecognized argument: --voice');
  });

  test('--name picks a sandbox, and --clone needs it', () => {
    expect(parseArgs(['--clone', '--name', 'fix-1'])).toMatchObject({ clone: true, name: 'fix-1' });
    expect(parseArgs(['shell', '--name=fix-1'])).toMatchObject({ command: 'shell', clone: false, name: 'fix-1' });
    expect(() => parseArgs(['--clone'])).toThrow('--clone needs --name');
    for (const name of ['', '-x', 'x-', 'X', 'a b', 'n'.repeat(33)]) {
      expect(() => parseArgs(['--name', name])).toThrow('--name takes');
    }
    expect(() => parseArgs(['--name'])).toThrow('--name takes');
  });
});

describe('stage log', () => {
  test('tags lines with stage and step after the level prefix, and closes each with its duration', async () => {
    resetLaunchLog();
    await stage('setup', () =>
      runSteps([
        ['copies', async () => ok('copied')],
        ['voice', async () => warn('no rec')],
      ]),
    );
    const lines = launchLogEntries().map((e) => `${e.level} ${e.text}`);
    expect(lines).toContain('ok OK: [setup/copies] copied');
    expect(lines).toContain('warning WARNING: [setup/voice] no rec');
    expect(lines.some((l) => /^info INFO: \[setup\] done in \d+\.\ds$/.test(l))).toBe(true);
    resetLaunchLog();
  });

  test('runs every step before rethrowing the first failure', async () => {
    resetLaunchLog();
    let finished = false;
    const run = stage('setup', () =>
      runSteps([
        ['fails', async () => { throw new Error('boom'); }],
        ['slow', async () => { await new Promise((r) => setTimeout(r, 20)); finished = true; }],
      ]),
    );
    await expect(run).rejects.toThrow('boom');
    expect(finished).toBe(true);
    await step('outside', async () => undefined);
    resetLaunchLog();
  });
});

describe('baseImages', () => {
  test('lists external FROM images once, skipping stages, scratch, our own images and build arguments', () => {
    const dockerfile = [
      'ARG BASE=x',
      'FROM --platform=linux/amd64 node:24-slim AS node',
      'FROM node AS again',
      'from docker/sandbox-templates:claude-code',
      'FROM safe-agent-cli/default:latest',
      'FROM $BASE',
      'FROM scratch',
      'FROM node:24-slim',
    ].join('\n');
    expect(baseImages(dockerfile)).toEqual(['node:24-slim', 'docker/sandbox-templates:claude-code']);
  });

  test("the default Dockerfile's bases are the official Node image and the image of sbx's Claude kit", () => {
    expect(baseImages(readFileSync(DEFAULT_DOCKERFILE, 'utf8'))).toEqual(['node:24-slim', 'docker.io/sbx/claude:latest']);
  });
});
