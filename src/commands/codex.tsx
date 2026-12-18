#!/usr/bin/env bun
import { runSafeAgentCli } from '../launcher/safe-agent-cli.js';
import { codexAdapter } from '../adapters/codex.js';
import { logFatal } from '../launch-log.js';

runSafeAgentCli(codexAdapter).catch((e: unknown) => {
  logFatal(e);
  process.exit(1);
});
