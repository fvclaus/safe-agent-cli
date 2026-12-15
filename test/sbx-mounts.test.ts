import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_SHARED_DIRS, desiredMounts, resolveSymlinkTarget, symlinkTargetMounts } from '../src/sbx/lifecycle/mounts.js';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A home with ~/.claude/hooks/notify.sh -> ../../shared/hooks/notify.sh (resolving), ~/.claude/hooks/gone.sh -> ../../shared/hooks/gone.sh (dangling, same parent) and ~/.claude/commands/broken.md -> ../../nonexistent/commands/broken.md (parent missing). */
function fixtureHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'sbx-mounts-'));
  homes.push(home);
  mkdirSync(join(home, 'shared', 'hooks'), { recursive: true });
  writeFileSync(join(home, 'shared', 'hooks', 'notify.sh'), '#!/bin/sh\n');
  mkdirSync(join(home, '.claude', 'hooks'), { recursive: true });
  mkdirSync(join(home, '.claude', 'commands'), { recursive: true });
  writeFileSync(join(home, '.claude', 'hooks', 'plain.sh'), '#!/bin/sh\n');
  symlinkSync('../../shared/hooks/notify.sh', join(home, '.claude', 'hooks', 'notify.sh'));
  symlinkSync('../../shared/hooks/gone.sh', join(home, '.claude', 'hooks', 'gone.sh'));
  symlinkSync('../../nonexistent/commands/broken.md', join(home, '.claude', 'commands', 'broken.md'));
  return home;
}

describe('resolveSymlinkTarget', () => {
  test('returns an absolute target unchanged', () => {
    expect(resolveSymlinkTarget('/home/user/.claude/hooks/notify.sh', '/opt/shared/hooks/notify.sh')).toBe('/opt/shared/hooks/notify.sh');
  });

  test("resolves a relative target against the symlink's own folder", () => {
    expect(resolveSymlinkTarget('/home/user/.claude/hooks/notify.sh', '../../shared/hooks/notify.sh')).toBe(
      '/home/user/shared/hooks/notify.sh',
    );
  });

  test("collapses '..' segments beyond the symlink's folder depth", () => {
    expect(resolveSymlinkTarget('/a/b/link', '../../../c')).toBe('/c');
  });
});

describe('symlinkTargetMounts', () => {
  test('mounts the resolved parent folder once for every link into it', () => {
    const home = fixtureHome();
    const { mounts, warnings } = symlinkTargetMounts(home, ['hooks']);
    expect(mounts).toEqual([`${join(home, 'shared', 'hooks')}:ro`]);
    expect(warnings).toEqual([]);
  });

  test("warns instead of mounting when a target's parent does not exist", () => {
    const home = fixtureHome();
    const { mounts, warnings } = symlinkTargetMounts(home, ['commands']);
    expect(mounts).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(join(home, 'nonexistent', 'commands'));
  });

  test('skips a shared folder that does not exist, without a warning', () => {
    expect(symlinkTargetMounts(fixtureHome(), ['output-styles'])).toEqual({ mounts: [], warnings: [] });
  });
});

describe('desiredMounts', () => {
  test('lists the project first, then every shared folder read-only, then the symlink parents', () => {
    const home = fixtureHome();
    const { mounts, warnings } = desiredMounts('/some/project', home);
    expect(mounts).toEqual([
      '/some/project',
      ...CLAUDE_SHARED_DIRS.map((d) => `${join(home, '.claude', d)}:ro`),
      `${join(home, 'shared', 'hooks')}:ro`,
    ]);
    expect(warnings).toHaveLength(1);
  });

  test('creates missing shared folders, since sbx refuses a workspace that does not exist', () => {
    const home = fixtureHome();
    desiredMounts('/some/project', home);
    expect(existsSync(join(home, '.claude', 'workflows'))).toBe(true);
  });

  test('skips a shared folder that is a dangling symlink, with a warning', () => {
    const home = fixtureHome();
    symlinkSync(join(home, 'missing-agents'), join(home, '.claude', 'agents'));
    const { mounts, warnings } = desiredMounts('/some/project', home);
    expect(mounts).not.toContain(`${join(home, '.claude', 'agents')}:ro`);
    expect(warnings.some((w) => w.includes(join(home, '.claude', 'agents')))).toBe(true);
  });
});
