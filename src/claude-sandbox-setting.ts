import chalk from 'chalk';
import { claudeLocalSettingsPath, updateClaudeLocalSettings } from './claude-local-settings.js';

// Forces `sandbox.enabled: true` in the project's .claude/settings.local.json
// for the bwrap-based (safe-claude-code) path, where Claude Code's own sandbox
// is the only isolation in play.
export function ensureClaudeSandboxEnabled(log: (msg: string) => void): void {
  const written = updateClaudeLocalSettings(log, (settings) => {
    const sandbox = (settings['sandbox'] ?? {}) as Record<string, unknown>;
    sandbox['enabled'] = true;
    settings['sandbox'] = sandbox;
  });
  if (written) {
    log(chalk.bold.green('OK:') + ` sandbox.enabled set to true in ${claudeLocalSettingsPath()}`);
  }
}
