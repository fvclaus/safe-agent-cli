#!/usr/bin/env bun
import { runSafeAgentCli } from '../launcher/safe-agent-cli.js';
import { claudeCodeAdapter } from '../adapters/claude-code.js';
import { logFatal } from '../launch-log.js';

runSafeAgentCli(claudeCodeAdapter).catch((e: unknown) => {
  logFatal(e);
  process.exit(1);
});
