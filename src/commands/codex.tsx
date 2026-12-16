#!/usr/bin/env bun
import { runSafeAgentCli } from '../launcher/safe-agent-cli.js';
import { codexAdapter } from '../adapters/codex.js';
import { log } from '../launch-log.js';

runSafeAgentCli(codexAdapter).catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  log('error', msg);
  process.exit(1);
});
