import { basename } from 'node:path';
import React, { useState } from 'react';
import { Box, Text, render, useApp, useInput, useWindowSize } from 'ink';
import { checklistKey, initialChecklistState, type ChecklistOutcome, type ChecklistRow } from '../checklist.js';
import { displayPath, tildePath } from '../paths.js';

export interface DanglingWorktree {
  path: string;
  head: string;
  branch: string | undefined;
  /** Why it is listed. */
  reason: string;
  missing: boolean;
  /** `git status` lines of modified, staged and untracked files. */
  uncommitted: string[];
  /** Commits that are in no other branch and no merged pull request. */
  unmergedCommits: number;
  /** Ignored files and folders, which git deletes without asking. Files first. */
  ignored: string[];
  /** Why it can't be deleted now, if so. */
  blocked: string | undefined;
}

/** What deleting it would lose for good. */
export function lossesOf({ uncommitted, unmergedCommits }: DanglingWorktree): string[] {
  const count = (n: number, what: string) => (n === 0 ? [] : [`${n} ${what}${n === 1 ? '' : 's'}`]);
  return [...count(uncommitted.length, 'uncommitted change'), ...count(unmergedCommits, 'unmerged commit')];
}

export function checklistRowOf(worktree: DanglingWorktree): ChecklistRow {
  if (worktree.blocked !== undefined) return 'fixed';
  return lossesOf(worktree).length > 0 ? 'space-only' : 'normal';
}

const MAX_IGNORED_SHOWN = 5;
/** Lines around the list: title, repository, explanation, keys and the blank ones between them. */
const LINES_AROUND_LIST = 13;
const LINES_PER_WORKTREE = 3;

/** The part of `count` entries to show when only `size` fit: a window that keeps `cursor` near its middle. */
export function visibleRange(count: number, cursor: number, size: number): { start: number; end: number } {
  const start = Math.max(0, Math.min(cursor - Math.floor(size / 2), count - size));
  return { start, end: Math.min(count, start + size) };
}

/** `a, b, c +2 more` */
export function ignoredSummary(ignored: readonly string[]): string {
  const more = ignored.length - MAX_IGNORED_SHOWN;
  return ignored.slice(0, MAX_IGNORED_SHOWN).join(', ') + (more > 0 ? ` +${more} more` : '');
}

interface RowProps {
  projectRoot: string;
  worktree: DanglingWorktree;
  active: boolean;
  checked: boolean;
}

const WorktreeRow: React.FC<RowProps> = ({ projectRoot, worktree, active, checked }) => {
  const { path, branch, reason, missing, ignored, blocked } = worktree;
  const losses = lossesOf(worktree);
  const box = blocked !== undefined ? '[-]' : checked ? '[x]' : '[ ]';
  const color = active ? { color: 'cyan' } : {};
  return (
    <Box gap={1}>
      <Box flexShrink={0}>
        <Text {...color}>{active ? '›' : ' '} {box}</Text>
      </Box>
      <Box flexDirection="column">
        <Text {...color}>
          {displayPath(path, projectRoot)}{branch !== undefined && branch !== basename(path) && ` · branch ${branch}`}{' '}
          <Text dimColor>({reason}{missing && ', folder is gone'})</Text>
        </Text>
        {blocked !== undefined && <Text color="yellow">{blocked}</Text>}
        {blocked === undefined && losses.length > 0 && <Text color="red">would lose {losses.join(', ')}</Text>}
        {blocked === undefined && ignored.length > 0 && (
          <Text dimColor>also deletes ignored: {ignoredSummary(ignored)}</Text>
        )}
      </Box>
    </Box>
  );
};

interface PromptProps {
  projectRoot: string;
  worktrees: DanglingWorktree[];
  onDone: (outcome: ChecklistOutcome) => void;
}

const DanglingWorktreesChecklist: React.FC<PromptProps> = ({ projectRoot, worktrees, onDone }) => {
  const { exit } = useApp();
  const { rows } = useWindowSize();
  const [state, setState] = useState(() => initialChecklistState(worktrees.map(checklistRowOf)));

  useInput((input, key) => {
    const step = checklistKey(state, input, key);
    if (step.kind === 'update') {
      setState(step.state);
      return;
    }
    onDone(step.outcome);
    exit();
  });

  const size = Math.max(1, Math.floor((rows - LINES_AROUND_LIST) / LINES_PER_WORKTREE));
  const { start, end } = visibleRange(worktrees.length, state.cursor, size);
  return (
    <Box flexDirection="column" gap={1}>
      <Text bold color="cyan">Dangling git worktrees</Text>
      <Text dimColor>Repository: {tildePath(projectRoot)}</Text>
      <Box flexDirection="column">
        {start > 0 && <Text dimColor>  ↑ {start} more</Text>}
        {worktrees.slice(start, end).map((worktree, i) => (
          <WorktreeRow
            key={worktree.path}
            projectRoot={projectRoot}
            worktree={worktree}
            active={start + i === state.cursor}
            checked={state.checked[start + i] ?? false}
          />
        ))}
        {end < worktrees.length && <Text dimColor>  ↓ {worktrees.length - end} more</Text>}
      </Box>
      <Text dimColor>
        Checked worktrees are deleted together with their local branch. "a" leaves out those that would lose work:
        check them one by one. The others are listed again on the next launch.
      </Text>
      <Text dimColor>↑/↓ move · Space toggle · a all/none · Enter delete checked and launch · Esc keep all · Ctrl+C abort</Text>
    </Box>
  );
};

export async function promptDanglingWorktrees(projectRoot: string, worktrees: DanglingWorktree[]): Promise<ChecklistOutcome> {
  let outcome: ChecklistOutcome = null;
  const { waitUntilExit } = render(
    <DanglingWorktreesChecklist projectRoot={projectRoot} worktrees={worktrees} onDone={(o) => { outcome = o; }} />,
    { exitOnCtrlC: false },
  );
  await waitUntilExit();
  return outcome;
}
