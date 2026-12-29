import React, { useState } from 'react';
import { Box, Text, render, useApp, useInput } from 'ink';
import { checklistKey, initialChecklistState, type ChecklistOutcome } from '../checklist.js';
import { displayPath, tildePath } from '../paths.js';
import type { SymlinkCandidate } from './symlink-scan.js';

// One checklist for every not-yet-approved symlink, instead of a [y/N]
// question per symlink.

interface ChecklistProps {
  projectRoot: string;
  candidates: SymlinkCandidate[];
  onDone: (outcome: ChecklistOutcome) => void;
}

const SymlinkChecklist: React.FC<ChecklistProps> = ({ projectRoot, candidates, onDone }) => {
  const { exit } = useApp();
  const [state, setState] = useState(() => initialChecklistState(candidates.map(() => 'normal')));

  useInput((input, key) => {
    const step = checklistKey(state, input, key);
    if (step.kind === 'update') {
      setState(step.state);
      return;
    }
    onDone(step.outcome);
    exit();
  });

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold color="cyan">
        Project symlinks pointing outside the project dir
      </Text>
      <Text dimColor>Project: {tildePath(projectRoot)}</Text>
      <Box flexDirection="column">
        {candidates.map((candidate, i) => (
          <Text key={candidate.source} {...(i === state.cursor && { color: 'cyan' })}>
            {i === state.cursor ? '›' : ' '} {state.checked[i] ? '[x]' : '[ ]'} {displayPath(candidate.source, projectRoot)} → {displayPath(candidate.target, projectRoot)}
          </Text>
        ))}
      </Box>
      <Text dimColor>
        Checked files are copied into the sandbox at the same path on every launch, so the symlinks resolve
        there. The copy is one-way: edits inside the sandbox are overwritten, and the file stays in the sandbox
        until it is recreated.
      </Text>
      <Text dimColor>↑/↓ move · Space toggle · a all/none · Enter confirm · Esc decline all · Ctrl+C abort</Text>
    </Box>
  );
};

export async function promptSymlinkChecklist(
  projectRoot: string,
  candidates: SymlinkCandidate[],
): Promise<ChecklistOutcome> {
  let outcome: ChecklistOutcome = null;
  const { waitUntilExit } = render(
    <SymlinkChecklist
      projectRoot={projectRoot}
      candidates={candidates}
      onDone={(o) => { outcome = o; }}
    />,
    { exitOnCtrlC: false },
  );
  await waitUntilExit();
  return outcome;
}
