import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProjectSetup, runProjectSetup, setupContext, type ProjectSetup } from '../src/sbx/lifecycle/project-setup.js';
import { buildsOnDefaultImage, resolveProject } from '../src/sbx/lifecycle/project.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function projectWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'project-setup-test-'));
  dirs.push(root);
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'sbx'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, 'sbx', name), content);
  return root;
}

const contextOf = (root: string) => setupContext(resolveProject(undefined, { sandboxName: 'claude-x', clone: false }, root));

describe('project setup', () => {
  test('loads sbx/sbx.setup.ts and gives it the context and runDefault', async () => {
    const root = projectWith({
      Dockerfile: 'FROM safe-agent-cli/default:latest\n',
      'sbx.setup.ts': `
        export const seen: unknown[] = [];
        export const networkAllow = () => ['example.com'];
        export async function sandboxSetup(ctx: any, runDefault: () => Promise<void>) {
          await runDefault();
          await ctx.step('nested', async () => { seen.push(ctx.sandboxName, ctx.projectRoot, ctx.perProject, ctx.onSharedImage); });
        }`,
    });
    const setup = (await loadProjectSetup(root)) as ProjectSetup & { seen: unknown[] };
    expect(await setup.networkAllow?.()).toEqual(['example.com']);
    await runProjectSetup(setup, contextOf(root));
    expect(setup.seen).toEqual(['claude-x', root, true, true]);
  });

  test('a project without one has nothing to run', async () => {
    const root = projectWith({});
    expect(await loadProjectSetup(root)).toEqual({});
    await runProjectSetup({}, contextOf(root));
  });

  test('rejects a setup that returns no Promise or holds the event loop', async () => {
    const ctx = contextOf(projectWith({}));
    await expect(runProjectSetup({ sandboxSetup: (() => {}) as never }, ctx)).rejects.toThrow('must return a Promise');
    const blocking = async () => {
      Bun.sleepSync(300);
      await Bun.sleep(30);
    };
    await expect(runProjectSetup({ sandboxSetup: blocking }, ctx, 200)).rejects.toThrow('held the launcher');
    await runProjectSetup({ sandboxSetup: () => Bun.sleep(300) }, ctx, 200);
  });
});

test('buildsOnDefaultImage finds the image in any stage', () => {
  expect(buildsOnDefaultImage('FROM node:24 AS n\nFROM --platform=linux/amd64 safe-agent-cli/default AS x\n')).toBe(true);
  expect(buildsOnDefaultImage('FROM safe-agent-cli/default-other:latest\n# FROM safe-agent-cli/default\n')).toBe(false);
});
