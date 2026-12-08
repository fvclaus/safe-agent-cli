import React from 'react';
import { Box, Text, render, useApp, useInput, type Key } from 'ink';
import type { EffortLevelDifference } from './default-effort-level.js';

// Asked when the project's effort settings differ from the global
// effortLevel. Enter does nothing, so a stray keypress neither rewrites the
// project's settings nor silences the question for good.

export type EffortLevelUpdateChoice = 'update' | 'keep' | 'abort';

/** Pure key handling, kept apart from Ink so it can be tested directly; undefined keeps the prompt open. */
export function effortLevelUpdateKey(input: string, key: Partial<Key>): EffortLevelUpdateChoice | undefined {
  if (key.ctrl && input === 'c') return 'abort';
  if (key.escape) return 'abort';
  if (input === 'y' || input === 'Y') return 'update';
  if (input === 'n' || input === 'N') return 'keep';
  return undefined;
}

export interface EffortLevelUpdatePromptProps {
  globalEffortLevel: string;
  differences: EffortLevelDifference[];
}

function shown(value: unknown): string {
  return value === undefined ? '(not set)' : JSON.stringify(value);
}

const EffortLevelUpdatePrompt: React.FC<EffortLevelUpdatePromptProps & {
  onChoice: (choice: EffortLevelUpdateChoice) => void;
}> = ({ globalEffortLevel, differences, onChoice }) => {
  const { exit } = useApp();

  useInput((input, key) => {
    const choice = effortLevelUpdateKey(input, key);
    if (choice === undefined) return;
    onChoice(choice);
    exit();
  });

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold color="cyan">This project's effort level differs from your global effortLevel</Text>
      <Box flexDirection="column">
        <Text>{'  '}global effortLevel: {shown(globalEffortLevel)} <Text dimColor>(~/.claude/settings.json)</Text></Text>
        <Text>{'  '}this project <Text dimColor>(.claude/settings.local.json)</Text>:</Text>
        {differences.map(({ setting, value }) => (
          <Text key={setting}>{'    '}{setting}: {shown(value)}</Text>
        ))}
      </Box>
      <Text dimColor>
        y sets effortLevel to {shown(globalEffortLevel)} in this project
        {differences.some(d => d.setting !== 'effortLevel')
          ? ' and removes its per-model effortLevel entries, which would override it'
          : ''}
        . n keeps the project's settings, and you are asked again only once the global effortLevel changes.
      </Text>
      <Text dimColor>y update and launch · n keep and launch · Esc/Ctrl+C abort</Text>
    </Box>
  );
};

export async function promptEffortLevelUpdate(props: EffortLevelUpdatePromptProps): Promise<EffortLevelUpdateChoice> {
  let choice: EffortLevelUpdateChoice = 'abort';
  const { waitUntilExit } = render(
    <EffortLevelUpdatePrompt {...props} onChoice={(c) => { choice = c; }} />,
    { exitOnCtrlC: false },
  );
  await waitUntilExit();
  return choice;
}
