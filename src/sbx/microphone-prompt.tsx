import React from 'react';
import { Box, Text, render, useApp, useInput, type Key } from 'ink';

export type MicrophoneChoice = 'share' | 'decline' | 'abort';

/** Pure key handling, kept apart from Ink so it can be tested directly; undefined keeps the prompt open. */
export function microphoneKey(input: string, key: Partial<Key>): MicrophoneChoice | undefined {
  if (key.escape || (key.ctrl && input === 'c')) return 'abort';
  if (input === 'y' || input === 'Y') return 'share';
  if (input === 'n' || input === 'N') return 'decline';
  return undefined;
}

const MicrophonePrompt: React.FC<{ onChoice: (choice: MicrophoneChoice) => void }> = ({ onChoice }) => {
  const { exit } = useApp();
  useInput((input, key) => {
    const choice = microphoneKey(input, key);
    if (choice === undefined) return;
    onChoice(choice);
    exit();
  });
  return (
    <Box flexDirection="column" gap={1}>
      <Text bold color="cyan">Share the microphone with sandboxes?</Text>
      <Text>
        Voice dictation in a sandbox needs it. While any sandbox is connected, and up to 10 minutes after, every sandbox
        and every program on this machine can then listen to your microphone without being asked.
      </Text>
      <Text dimColor>The answer is remembered on this machine.</Text>
      <Text dimColor>y share it · n launch without voice · Esc/Ctrl+C abort</Text>
    </Box>
  );
};

export async function promptMicrophone(): Promise<MicrophoneChoice> {
  let choice: MicrophoneChoice = 'abort';
  const { waitUntilExit } = render(<MicrophonePrompt onChoice={(c) => { choice = c; }} />, { exitOnCtrlC: false });
  await waitUntilExit();
  return choice;
}
