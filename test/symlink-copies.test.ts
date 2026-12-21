import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSymlinkCopyPlan, uncopyableReason } from '../src/sbx/symlink-copies.js';
import { loadSymlinkApprovals } from '../src/sbx/symlink-approvals.js';
import type { SymlinkCandidate } from '../src/sbx/symlink-scan.js';

// Every test works in a throwaway "home" holding both the project and the
// files outside it, so targets lie inside the home folder like real ones do.
interface Fixture {
  home: string;
  root: string;
  outside: string;
  approvalsPath: string;
}

async function withFixture(run: (f: Fixture) => Promise<void> | void): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'symlink-copies-home-'));
  const fixture: Fixture = {
    home,
    root: join(home, 'project'),
    outside: join(home, 'secrets'),
    approvalsPath: join(home, 'state.json'),
  };
  mkdirSync(fixture.root);
  mkdirSync(fixture.outside);
  try {
    await run(fixture);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function file(dir: string, name: string): string {
  const path = join(dir, name);
  writeFileSync(path, 'SECRET=1\n', 'utf8');
  return path;
}

function plan(f: Fixture, select: (cs: SymlinkCandidate[]) => Promise<boolean[] | null>) {
  return resolveSymlinkCopyPlan({ projectRoot: f.root, home: f.home, approvalsPath: f.approvalsPath, select });
}

const approveAll = async (cs: SymlinkCandidate[]) => cs.map(() => true);

describe('uncopyableReason', () => {
  test('a regular file inside the home folder can be copied', () =>
    withFixture((f) => {
      expect(uncopyableReason(file(f.outside, 'env'), f.home)).toBeUndefined();
    }));

  test('a file in a home subfolder whose name starts with ".." can be copied', () =>
    withFixture((f) => {
      const dotted = join(f.home, '..secrets');
      mkdirSync(dotted);
      expect(uncopyableReason(file(dotted, 'env'), f.home)).toBeUndefined();
    }));

  test('a folder cannot', () =>
    withFixture((f) => {
      expect(uncopyableReason(f.outside, f.home)).toContain('is a folder');
    }));

  test('a file outside the home folder cannot', () =>
    withFixture((f) => {
      expect(uncopyableReason(file(f.outside, 'env'), join(f.home, 'other-home'))).toContain('outside your home folder');
    }));

  test('the home folder itself cannot', () =>
    withFixture((f) => {
      expect(uncopyableReason(f.home, f.home)).toContain('outside your home folder');
    }));
});

describe('resolveSymlinkCopyPlan', () => {
  test('no candidates: no prompt, empty plan', () =>
    withFixture(async (f) => {
      let calls = 0;
      const result = await plan(f, async (cs) => { calls++; return cs.map(() => true); });
      expect(result).toEqual({ copies: [], declined: [], warnings: [], errors: [] });
      expect(calls).toBe(0);
    }));

  test('an approved file becomes a --copy switch and is remembered for the project', () =>
    withFixture(async (f) => {
      const target = file(f.outside, 'env');
      symlinkSync(target, join(f.root, '.env'));
      const result = await plan(f, approveAll);
      expect(result.copies).toEqual([{ source: join(f.root, '.env'), target }]);
      expect(result.errors).toEqual([]);
      expect(loadSymlinkApprovals(f.approvalsPath).store.data).toEqual({ [f.root]: { [join(f.root, '.env')]: target } });
    }));

  test('a declined file is neither copied nor remembered', () =>
    withFixture(async (f) => {
      const target = file(f.outside, 'env');
      symlinkSync(target, join(f.root, '.env'));
      const result = await plan(f, async (cs) => cs.map(() => false));
      expect(result.copies).toEqual([]);
      expect(result.declined).toEqual([{ source: join(f.root, '.env'), target }]);
      expect(loadSymlinkApprovals(f.approvalsPath).store.data).toEqual({});
    }));

  test('a previously approved (source, target) is not asked again', () =>
    withFixture(async (f) => {
      const target = file(f.outside, 'env');
      symlinkSync(target, join(f.root, '.env'));
      let calls = 0;
      const select = async (cs: SymlinkCandidate[]) => { calls++; return cs.map(() => true); };
      await plan(f, select);
      const second = await plan(f, select);
      expect(calls).toBe(1);
      expect(second.copies).toEqual([{ source: join(f.root, '.env'), target }]);
    }));

  test('the checklist gets every pending candidate at once; only checked ones are copied', () =>
    withFixture(async (f) => {
      const env = file(f.outside, 'env');
      const key = file(f.outside, 'key');
      symlinkSync(env, join(f.root, '.env'));
      symlinkSync(key, join(f.root, 'key'));
      const seen: string[][] = [];
      const result = await plan(f, async (cs) => {
        seen.push(cs.map((c) => c.source).sort());
        return cs.map((c) => c.source.endsWith('key'));
      });
      expect(seen).toEqual([[join(f.root, '.env'), join(f.root, 'key')]]);
      expect(result.copies).toEqual([{ source: join(f.root, 'key'), target: key }]);
      expect(result.declined).toEqual([{ source: join(f.root, '.env'), target: env }]);
    }));

  test('a folder target stops the launch before anything is asked', () =>
    withFixture(async (f) => {
      symlinkSync(f.outside, join(f.root, 'data'));
      let calls = 0;
      const result = await plan(f, async (cs) => { calls++; return cs.map(() => true); });
      expect(calls).toBe(0);
      expect(result.errors).toEqual([
        `${join(f.root, 'data')} -> ${f.outside}: target is a folder; only files can be copied into the sandbox`,
        'Fix or remove these symlink(s) before launching.',
      ]);
      expect(result.copies).toEqual([]);
    }));

  test('a target outside the home folder stops the launch before anything is asked', () =>
    withFixture(async (f) => {
      const elsewhere = mkdtempSync(join(tmpdir(), 'symlink-copies-elsewhere-'));
      try {
        const target = file(elsewhere, 'env');
        symlinkSync(target, join(f.root, '.env'));
        let calls = 0;
        const result = await plan(f, async (cs) => { calls++; return cs.map(() => true); });
        expect(calls).toBe(0);
        expect(result.errors).toHaveLength(2);
        expect(result.errors[0]).toContain('outside your home folder');
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    }));

  test('Ctrl+C in the checklist is an error and approves nothing', () =>
    withFixture(async (f) => {
      symlinkSync(file(f.outside, 'env'), join(f.root, '.env'));
      const result = await plan(f, async () => null);
      expect(result.errors).toEqual(['symlink approval aborted (Ctrl+C)']);
      expect(result.copies).toEqual([]);
      expect(loadSymlinkApprovals(f.approvalsPath).store.data).toEqual({});
    }));

  const headless = (f: Fixture, stopWithoutTerminal: boolean) =>
    resolveSymlinkCopyPlan({
      projectRoot: f.root, home: f.home, approvalsPath: f.approvalsPath, interactive: false, stopWithoutTerminal,
    });

  test('without a terminal, a not-yet-approved symlink is declined with a warning', () =>
    withFixture(async (f) => {
      symlinkSync(file(f.outside, 'env'), join(f.root, '.env'));
      const result = await headless(f, false);
      expect(result.errors).toEqual([]);
      expect(result.declined).toHaveLength(1);
      expect(result.warnings[0]).toContain('no terminal');
    }));

  test('without a terminal and with stopWithoutTerminal, a not-yet-approved symlink stops the launch', () =>
    withFixture(async (f) => {
      const target = file(f.outside, 'env');
      symlinkSync(target, join(f.root, '.env'));
      const result = await headless(f, true);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain(`${join(f.root, '.env')} -> ${target}`);
      expect(result.errors[0]).toContain('Run sbx-claude-code once from a terminal');
      expect(result.copies).toEqual([]);
    }));

  test('without a terminal and with stopWithoutTerminal, an approved symlink is copied', () =>
    withFixture(async (f) => {
      symlinkSync(file(f.outside, 'env'), join(f.root, '.env'));
      await plan(f, approveAll);
      const result = await headless(f, true);
      expect(result.errors).toEqual([]);
      expect(result.copies).toHaveLength(1);
    }));
});
