import { claudeLocalSettingsPath, updateClaudeLocalSettings } from './claude-local-settings.js';
import type { Log } from './launch-log.js';

// Forces `sandbox.enabled` in the project's .claude/settings.local.json —
// true for the bwrap-based (safe-claude-code) path, where Claude Code's own
// sandbox is the only isolation in play; false for the sbx path, where Claude
// Code runs inside an already isolated microVM and its own sandbox would only
// nest a second one inside it.
export function ensureClaudeSandboxSetting(enabled: boolean, log: Log, cwd: string = process.cwd()): void {
  const written = updateClaudeLocalSettings((settings) => {
    const sandbox = (settings['sandbox'] ?? {}) as Record<string, unknown>;
    sandbox['enabled'] = enabled;
    settings['sandbox'] = sandbox;
  }, cwd);
  if (written) {
    log('ok', `sandbox.enabled set to ${enabled} in ${claudeLocalSettingsPath(cwd)}`);
  }
}
