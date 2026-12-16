#!/usr/bin/env bun
import { runSafeAgentCli } from '../launcher/safe-agent-cli.js';
import { claudeCodeAdapter } from '../adapters/claude-code.js';
import { log } from '../launch-log.js';

runSafeAgentCli(claudeCodeAdapter).catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  log('error', msg);
  process.exit(1);
});
