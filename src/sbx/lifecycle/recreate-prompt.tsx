import React from 'react';
import { Box, Text, render, useApp, useInput, type Key } from 'ink';

// Asked when the sandbox was created from another image, with other mounts or
// limits, without one of the kits, or without a record. A recreate is the only
// way to apply any of these, and it wipes everything in the sandbox outside the
// mounted project, so Enter does nothing: only an explicit y recreates.

export type RecreateChoice = 'recreate' | 'keep' | 'abort';

/** Pure key handling, kept apart from Ink so it can be tested directly; undefined keeps the prompt open. */
export function recreateKey(input: string, key: Partial<Key>): RecreateChoice | undefined {
  if (key.ctrl && input === 'c') return 'abort';
  if (key.escape) return 'abort';
  if (input === 'y' || input === 'Y') return 'recreate';
  if (input === 'n' || input === 'N') return 'keep';
  return undefined;
}

export interface RecreatePromptProps {
  sandboxName: string;
  reasons: string[];
}

const RecreatePrompt: React.FC<RecreatePromptProps & { onChoice: (choice: RecreateChoice) => void }> = ({
  sandboxName,
  reasons,
  onChoice,
}) => {
  const { exit } = useApp();
  useInput((input, key) => {
    const choice = recreateKey(input, key);
    if (choice === undefined) return;
    onChoice(choice);
    exit();
  });
  return (
    <Box flexDirection="column" gap={1}>
      <Text bold color="cyan">Sandbox {sandboxName} is out of date</Text>
      <Box flexDirection="column">
        {reasons.map((reason) => (
          <Text key={reason}>{'  '}- {reason}</Text>
        ))}
      </Box>
      <Text dimColor>
        Recreating deletes everything in the sandbox outside the mounted project: packages installed at runtime,
        the sandbox's ~/.claude (session history, plugin cache, MCP registrations) and anything else written there.
        Project files live on the host and are not affected.
      </Text>
      <Text dimColor>y recreate and launch · n keep it as it is and launch · Esc/Ctrl+C abort</Text>
    </Box>
  );
};

export async function promptRecreate(props: RecreatePromptProps): Promise<RecreateChoice> {
  let choice: RecreateChoice = 'abort';
  const { waitUntilExit } = render(<RecreatePrompt {...props} onChoice={(c) => { choice = c; }} />, { exitOnCtrlC: false });
  await waitUntilExit();
  return choice;
}
