import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync,mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GENERATED_CLAUDE_LOCAL_MD_MARKER } from '../src/claude-fragments.js';

// The host steps with their real Ink prompts, in a pseudo-terminal, next to a
// stand-in for claude-sbx's live progress: it writes `<board>` on a timer unless
// `withTerminal` pauses it.

const HOST_STEPS = join(import.meta.dir, '../src/sbx/host-steps.ts');

function driver(project: string): string {
  return `
import { runHostSteps } from ${JSON.stringify(HOST_STEPS)};
let paused = false;
const board = setInterval(() => { if (!paused) process.stdout.write('<board>'); }, 5);
await runHostSteps({
  skipSettingsSchema: true,
  log: () => {},
  projectRoot: ${JSON.stringify(project)},
  workDir: ${JSON.stringify(project)},
  interactive: true,
  stopWithoutTerminal: true,
  withTerminal: async (body) => {
    paused = true;
    process.stdout.write('<pause>');
    try { return await body(); } finally {
      process.stdout.write(process.stdin.isRaw ? '<resume raw>' : '<resume>');
      paused = false;
    }
  },
});
clearInterval(board);
process.exit(0);
`;
}

describe('host-step prompts beside a live progress display', () => {
  test('every prompt runs inside withTerminal, and has released the terminal when it ends', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'host-steps-prompts-')));
    try {
      const project = join(home, 'project');
      const bin = join(home, 'bin');
      for (const dir of [join(home, '.claude'), join(project, '.claude'), join(project, 'sub'), bin]) {
        mkdirSync(dir, { recursive: true });
      }
      const executable = (name: string, script: string) => {
        writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
        chmodSync(join(bin, name), 0o755);
      };
      executable('sbx', 'exit 0');
      executable('gh', `echo '{"data":{"repository":{"nameWithOwner":"acme/app","defaultBranchRef":{"name":"main"}}}}'`);
      const git = (...args: string[]) => {
        const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
        const result = spawnSync('git', [...identity, ...args], { cwd: project, env: { ...process.env, HOME: home }, encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
      };
      git('init', '-q', '-b', 'main');
      git('remote', 'add', 'origin', 'https://github.com/acme/app.git');
      git('commit', '-q', '--allow-empty', '-m', 'base');
      git('worktree', 'add', '-q', '--detach', join(home, 'worktree'));
      writeFileSync(join(home, '.claude/settings.json'), '{"effortLevel":"high"}');
      writeFileSync(join(project, '.claude/settings.local.json'), '{"effortLevel":"low"}');
      writeFileSync(join(project, 'sub/CLAUDE.local.md'), GENERATED_CLAUDE_LOCAL_MD_MARKER);
      writeFileSync(join(home, 'secret.env'), '');
      symlinkSync(join(home, 'secret.env'), join(project, '.env'));
      writeFileSync(join(home, 'driver.ts'), driver(project));

      // The last line of each prompt, and the key that answers it.
      const answers = [
        ['d delete all and launch', 'd'],
        ['Enter delete checked and launch', '\r'],
        ['y update and launch', 'y'],
        ['Enter confirm', '\r'],
      ] as const;
      let output = '';
      let answered = 0;
      let seen = 0;
      const decoder = new TextDecoder();
      // CI is unset because Ink draws only its last frame when it is set.
      const { CI: _ci, ...env } = process.env;
      const proc = Bun.spawn([process.execPath, join(home, 'driver.ts')], {
        cwd: project,
        env: {
          ...env,
          HOME: home,
          PATH: `${bin}:${process.env['PATH']}`,
          TERM: 'xterm-256color',
          XDG_CONFIG_HOME: join(home, '.config'),
          XDG_CACHE_HOME: join(home, '.cache'),
          XDG_STATE_HOME: join(home, '.state'),
        },
        terminal: {
          cols: 200,
          rows: 50,
          data(terminal, data) {
            output += decoder.decode(data, { stream: true });
            const next = answers[answered];
            const at = next === undefined ? -1 : output.indexOf(next[0], seen);
            if (next === undefined || at === -1) return;
            seen = at + next[0].length;
            answered++;
            // Ink reads keys only once its input effect has run, after the first frame.
            setTimeout(() => terminal.write(next[1]), 100);
          },
        },
      });
      const timeout = setTimeout(() => proc.kill(), 15_000);
      const exitCode = await proc.exited;
      clearTimeout(timeout);

      expect({ exitCode, answered }, output).toEqual({ exitCode: 0, answered: 4 });
      const prompts = [...output.matchAll(/<pause>(.*?)<resume>/gs)].map((m) => m[1]!);
      expect(prompts).toHaveLength(4);
      prompts.forEach((prompt, i) => {
        expect(prompt).toContain(answers[i]![0]);
        expect(prompt).not.toContain('<board>');
      });
      expect(JSON.parse(readFileSync(join(project, '.claude/settings.local.json'), 'utf8')).effortLevel).toBe('high');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);
});
