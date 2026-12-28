import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter } from '../launcher/safe-agent-cli.js';
import { LAUNCH_LOG_ENV, LAUNCH_LOG_PLUGIN_DIR, log } from '../launch-log.js';
import { ensureClaudeSandboxSetting } from '../claude-sandbox-setting.js';
import { SKIP_UPDATE_FLAG, updateClaudeCode } from '../claude-update.js';
import { claudeSettingsPaths, SKIP_SETTINGS_SCHEMA_FLAG, verifyClaudeSettings } from '../claude-settings-validation.js';
import { ensureDefaultModel } from '../default-model.js';
import { ensureDefaultEffortLevel } from '../default-effort-level.js';
import { mergeReadPaths, safeChainReadPaths } from '../safe-chain.js';
import { loadUserSettings, type UserSettings } from '../user-settings.js';
import { expandHome, formatGenerateSummary, generateClaudeLocalMd, type MatchContext } from '../claude-fragments.js';
import {
  isRtkHookInstalled,
  missingRtkWritePaths,
  rtkInitializationFailures,
  verifyRtkVersion,
} from '../rtk.js';
import { resolveRealBwrap } from '../real-bwrap.js';
import { bwrapStubDir, verifyBwrapStubOrExit } from '../bwrap-stub.js';
import { hostPorts } from '../host-ports.js';
import { hostHookUrl, notifyHookRegistrations, withNotifyHooks } from '../notify/hooks.js';
import { ensureNotifyRelay, relayOptionsFrom } from '../notify/relay.js';

// The bwrap shim and git-sandboxed, both run from here.
const BIN_DIR = fileURLToPath(new URL('../bin/', import.meta.url)).replace(/\/$/, '');
const BWRAP_SHIM = join(BIN_DIR, 'bwrap');

// Claude Code's sandbox masks these .claude/ subdirectories (they're on its
// denyWithinAllow list). When a path doesn't exist on disk, bwrap has to
// fabricate a throwaway mountpoint through the read-write bind of the project
// root — which surfaces to any concurrent process as a real 0-byte stub file
// (and, observed with a long-running background process, a spurious nested
// .claude/.claude/ tree). Pre-creating each as a real directory with a tracked
// .gitkeep gives bwrap an existing mountpoint to bind over, so it never writes
// stubs into the working tree. Idempotent.
const CLAUDE_MASKED_DIRS = ['agents', 'commands', 'hooks', 'routines', 'skills', 'workflows', 'output-styles'];

function ensureClaudeStubDirs(): void {
  for (const name of CLAUDE_MASKED_DIRS) {
    const dir = join(process.cwd(), '.claude', name);
    // A previous launch may have leaked a bind-mount stub here as a *file* (or
    // symlink) rather than a directory. mkdirSync(recursive) is a no-op when the
    // target is already a directory, but throws EEXIST when it's a non-directory
    // — so clear that stub first before (re)creating the real directory.
    if (existsSync(dir) && !lstatSync(dir).isDirectory()) {
      rmSync(dir, { force: true });
    }
    mkdirSync(dir, { recursive: true });
    const gitkeep = join(dir, '.gitkeep');
    if (!existsSync(gitkeep)) writeFileSync(gitkeep, '', 'utf8');
  }
  log('ok', `ensured .claude/{${CLAUDE_MASKED_DIRS.join(',')}}/ exist with .gitkeep`);
}

// The sandbox leaves bind-mount stubs in the working tree on every launch (see
// ensureClaudeStubDirs for the .claude/ directory case). The file stubs below
// can't be pre-created as directories, so we keep them out of version control —
// along with CLAUDE.local.md, which this tool regenerates per launch (see
// generateClaudeLocalMdOrExit) and which is personal by definition. Each launch
// ensures .gitignore carries these patterns; only genuinely missing lines are
// appended, under their group comment, so it's idempotent and never clobbers a
// user's existing entries.
const GITIGNORE_STUB_GROUPS = [
  {
    comment: '# Claude Code sandbox bind-mount stubs (created automatically on each launch)',
    patterns: [
      '.bash_profile', '.bashrc', '.gitconfig', '.gitmodules', '.idea',
      '.mcp.json', '.profile', '.ripgreprc', '.zprofile', '.zshrc',
    ],
  },
  {
    comment: [
      '# Same, under .claude/. The masked *directories* (agents, commands, hooks,',
      '# routines, skills, workflows, output-styles) are pre-created with a tracked .gitkeep by',
      '# safe-claude-code so bwrap binds over them instead of leaking stubs. These two',
      "# are files, not directories, so they can't be .gitkeep'd; ignore their launch-time stubs.",
    ].join('\n'),
    patterns: ['.claude/launch.json', '.claude/scheduled_tasks.json'],
  },
  {
    comment: [
      '# CLAUDE.local.md is personal, per-launch context — safe-claude-code regenerates',
      '# it from claudeFragmentsDir on every launch (when configured). Never commit it.',
    ].join('\n'),
    patterns: ['CLAUDE.local.md'],
  },
];

function ensureGitignoreStubs(): void {
  const gitignorePath = join(process.cwd(), '.gitignore');
  const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
  const present = new Set(
    existing.split('\n').map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('#')),
  );

  const blocks: string[] = [];
  let added = 0;
  for (const group of GITIGNORE_STUB_GROUPS) {
    const missing = group.patterns.filter(p => !present.has(p));
    if (missing.length === 0) continue;
    blocks.push(`${group.comment}\n${missing.join('\n')}`);
    added += missing.length;
  }
  if (blocks.length === 0) return;

  const sep = existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  writeFileSync(gitignorePath, existing + sep + blocks.join('\n\n') + '\n', 'utf8');
  log('ok', `added ${added} pattern(s) to ${gitignorePath}`);
}

function ensureProjectSettingsJson(): void {
  const settingsPath = join(process.cwd(), '.claude', 'settings.json');
  let settings: Record<string, unknown> = {};

  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    } catch (e) {
      log('error', `Could not parse ${settingsPath}: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
  }

  const before = JSON.stringify(settings);
  settings['$schema'] = 'https://json.schemastore.org/claude-code-settings.json';
  const sandbox = (settings['sandbox'] ?? {}) as Record<string, unknown>;
  const filesystem = (sandbox['filesystem'] ?? {}) as Record<string, unknown>;
  filesystem['allowWrite'] = ['.'];
  filesystem['allowRead'] = ['.'];
  sandbox['filesystem'] = filesystem;
  settings['sandbox'] = sandbox;

  // Don't rewrite (and reformat) the file when the desired values are already
  // present — some projects require their settings formatted a specific way.
  if (JSON.stringify(settings) === before) return;

  mkdirSync(join(process.cwd(), '.claude'), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  log('ok', `sandbox.filesystem set in ${settingsPath}`);
}

// safe-chain's install dirs are absolute and user-specific (e.g.
// ~/.safe-chain, ~/.nvm/versions/node/<v>), so they belong in the user's global
// settings — not the committed project settings.json. Merge them into
// ~/.claude/settings.json so the sandbox can resolve the `safe-chain` binary and
// stop printing "safe-chain is not available to protect you from installing
// malware" on every npm/pip/python3 call. Idempotent: only writes when a path is
// genuinely missing, and never clobbers unrelated settings.
function ensureUserSafeChainReadAccess(): void {
  const safeChainPaths = safeChainReadPaths();
  if (safeChainPaths.length === 0) return;

  const home = homedir();
  const settingsPath = join(home, '.claude', 'settings.json');
  if (!existsSync(settingsPath)) {
    log('error', `${settingsPath} not found — it is needed for the safe-chain sandbox read-access setup.`);
    process.exit(1);
  }

  let settings: Record<string, unknown>;
  try {
    settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
  } catch (e) {
    log('error', `Could not parse ${settingsPath}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }

  const sandbox = (settings['sandbox'] ?? {}) as Record<string, unknown>;
  const filesystem = (sandbox['filesystem'] ?? {}) as Record<string, unknown>;
  const allowRead = Array.isArray(filesystem['allowRead'])
    ? (filesystem['allowRead'] as string[])
    : [];

  const merged = mergeReadPaths(allowRead, safeChainPaths, home);
  if (merged === null) return; // already covered — nothing to do

  filesystem['allowRead'] = merged;
  sandbox['filesystem'] = filesystem;
  settings['sandbox'] = sandbox;
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  const added = merged.slice(allowRead.length);
  log('ok', `granted sandbox read access to safe-chain in ${settingsPath}: ${added.join(', ')}`);
}

// rtk (https://github.com/rtk-ai/rtk) rewrites Bash calls through a PreToolUse
// hook to compress command output. When it's absent or half-installed, Claude
// runs fine but burns tokens all session with nothing to flag it — so users
// who opt in via the `checkRtk` user setting get a hard stop instead. See
// ../rtk.ts for the checks themselves; this just reports their results.
function verifyRtkInitialized(): void {
  const failures = rtkInitializationFailures();
  if (failures.length === 0) {
    log('ok', 'rtk is initialized');
    return;
  }
  log('error', 'checkRtk is enabled but rtk is not properly initialized:');
  for (const f of failures) log('error', `  - ${f}`);
  log('error', 'Fix with (see https://github.com/rtk-ai/rtk):');
  log('error', '  rtk init -g', { command: true });
  process.exit(1);
}

function verifyRtkWriteAccess(): void {
  const missing = missingRtkWritePaths();
  if (missing.length === 0) return;

  const settingsPath = join(homedir(), '.claude', 'settings.json');
  log(
    'error', `checkRtk is enabled but ${settingsPath} is missing sandbox write access for: ${missing.join(', ')}`,
  );
  log('error', `  Add to sandbox.filesystem.allowWrite: ${JSON.stringify(missing)}`);
  process.exit(1);
}

// A global ~/.claude/CLAUDE.md is easy to forget about once you've moved to
// fragment-generated CLAUDE.local.md — its content isn't part of any
// fragment and won't show up there. Non-fatal: existing is a plausible
// deliberate choice (e.g. content that doesn't fit the fragment model), not
// an error, so this only warns rather than aborting.
function warnIfGlobalClaudeMdExists(): void {
  const path = join(homedir(), '.claude', 'CLAUDE.md');
  if (existsSync(path)) {
    log(
      'warning', `${path} exists — its content is separate from the fragments in claudeFragmentsDir and won't appear in the generated CLAUDE.local.md.`,
    );
  }
}

export interface SandboxSettingsFile {
  sandbox?: {
    credentials?: { envVars?: Array<{ name?: string; mode?: string }> };
    excludedCommands?: string[];
  };
}

// Same 3 files, same union-across-all approach as the bwrap shim's allowWrite/denyWrite
// merge (src/bin/bwrap) — this matches Claude Code's actual settings merge model.
// verifyClaudeSettings already validated these files' JSON earlier in prepareLaunch,
// so parse failures here are unexpected; skip the file defensively rather than crash the
// launcher over it.
function readSandboxSettingsFiles(): SandboxSettingsFile[] {
  const files: SandboxSettingsFile[] = [];
  for (const p of claudeSettingsPaths()) {
    if (!existsSync(p)) continue;
    try {
      files.push(JSON.parse(readFileSync(p, 'utf8')) as SandboxSettingsFile);
    } catch {
      continue;
    }
  }
  return files;
}

// Claude Code's own sandbox can mask GITHUB_TOKEN (sandbox.credentials.envVars,
// mode: "mask"), independent of anything this repo controls — see git-sandboxed's own
// runtime prefix check for the matching runtime-side signal. Reading the declared
// config here lets the launcher fail fast, before the agent starts, instead of every
// git-sandboxed push silently failing to authenticate later.
function isGithubTokenMasked(): boolean {
  return readSandboxSettingsFiles().some(f =>
    (f.sandbox?.credentials?.envVars ?? []).some(v => v.name === 'GITHUB_TOKEN' && v.mode === 'mask'),
  );
}

// Plain `git …` needs a 'git *' exclusion, plus 'rtk git *' when the rtk hook rewrites it to `rtk git …`.
export function missingGitExcludedCommands(files: SandboxSettingsFile[], rtk: boolean): string[] {
  const entries = new Set(files.flatMap(f => f.sandbox?.excludedCommands ?? []));
  return ['git *', ...(rtk ? ['rtk git *'] : [])].filter(e => !entries.has(e));
}

// git-sandboxed is always bind-mounted onto PATH when --gh is enabled (see
// src/bin/bwrap), independent of claudeFragmentsDir — but its usage
// instructions only reach the agent via the built-in fragment merged into
// CLAUDE.local.md, which requires claudeFragmentsDir to be configured at all.
// Without it the tool is present but undiscoverable, so the launch stops.
function abortGithubEnabledWithoutFragments(): never {
  log(
    'error', '--gh is enabled but claudeFragmentsDir is not configured — the agent has no way to learn ' +
      'about git-sandboxed (a git wrapper that authenticates with GITHUB_TOKEN). Configure ' +
      'claudeFragmentsDir in ~/.config/safe-agent-cli/settings.json to surface its usage instructions.',
  );
  process.exit(1);
}

// claudeFragmentsDir's mere presence is the on/off switch for generating
// CLAUDE.local.md (see user-settings.ts) — no separate boolean. Any failure
// (missing dir, malformed fragment, non-GitHub remote) aborts the launch,
// same as verifyRtkInitialized: this feature never silently degrades.
function generateClaudeLocalMdOrExit(
  fragmentsDir: string,
  launch: Omit<MatchContext, 'org' | 'isolation'>,
): void {
  const dir = expandHome(fragmentsDir, homedir());
  try {
    const result = generateClaudeLocalMd(dir, process.cwd(), { isolation: 'proxy', ...launch });
    log(
      'ok', `generated CLAUDE.local.md from ${formatGenerateSummary(result, dir)}`,
    );
  } catch (e) {
    log('error', `failed to generate CLAUDE.local.md: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

/**
 * The integrations' temp dirs (gh/gcloud config) only need to be writable by the
 * CLIs Claude runs in its Bash sandbox, so they go into `sandbox.filesystem.allowWrite`
 * of the flag settings. `--add-dir` would also grant them as working directories,
 * which makes Claude Code ask the user to trust each fresh temp dir on every launch.
 */
export function buildFlagSettingsArgs(
  credentialEnv: Record<string, string>,
  writableDirs: string[],
  hooks: Record<string, unknown> = {},
): string[] {
  const settings: Record<string, unknown> = {};
  if (Object.keys(credentialEnv).length > 0) settings['env'] = credentialEnv;
  if (writableDirs.length > 0) settings['sandbox'] = { filesystem: { allowWrite: writableDirs } };
  if (Object.keys(hooks).length > 0) settings['hooks'] = hooks;
  return Object.keys(settings).length > 0 ? ['--settings', JSON.stringify(settings)] : [];
}

/**
 * The notification relay's hooks for this session, as a `hooks` settings
 * value, or none when notifications are off or unavailable. They ride the flag
 * settings, which Claude Code merges with the hooks of every settings file.
 */
async function notifyHooks(settings: UserSettings): Promise<Record<string, unknown>> {
  if (!(await ensureNotifyRelay(hostPorts().relay, relayOptionsFrom(settings), log))) return {};
  const url = hostHookUrl(hostPorts().relay);
  const withHooks = withNotifyHooks({}, url, notifyHookRegistrations(url, settings.notifyImmediate));
  return (withHooks?.['hooks'] as Record<string, unknown> | undefined) ?? {};
}

// Set by prepareLaunch, read by buildLaunchArgs.
let sessionHooks: Record<string, unknown> = {};

export const claudeCodeAdapter: AgentAdapter = {
  programName: 'safe-claude-code',
  brief: 'Launch Claude Code with GCP service-account impersonation.',
  executable: 'claude',
  forwardedArgsTarget: 'claude',
  launchLabel: 'Claude Code',
  showLaunchLog: true,
  flags: [
    {
      name: SKIP_SETTINGS_SCHEMA_FLAG,
      help: 'Skip validating Claude settings against the schemastore\nschema, cached per Claude version (JSON syntax is still\nchecked).',
    },
    {
      name: SKIP_UPDATE_FLAG,
      help: "Skip `claude update` (otherwise it runs at most once a day).",
    },
  ],
  prepareLaunch: async (context) => {
    updateClaudeCode(log, { skip: context.args.adapterFlags.has(SKIP_UPDATE_FLAG) });
    verifyBwrapStubOrExit(BWRAP_SHIM, log);
    await verifyClaudeSettings(
      claudeSettingsPaths(),
      context.args.adapterFlags.has(SKIP_SETTINGS_SCHEMA_FLAG),
      log,
    );
    const settings = loadUserSettings();
    if (settings.checkRtk) {
      verifyRtkInitialized();
      verifyRtkVersion(log);
      verifyRtkWriteAccess();
    }
    warnIfGlobalClaudeMdExists();
    const github = context.githubToken !== undefined;
    const githubMasked = github && isGithubTokenMasked();
    const rtk = isRtkHookInstalled();
    if (github) {
      const missingGitExclusions = githubMasked ? missingGitExcludedCommands(readSandboxSettingsFiles(), rtk) : [];
      if (missingGitExclusions.length > 0) {
        const rtkReason = missingGitExclusions.includes('rtk git *')
          ? " ('rtk git *' because the rtk hook rewrites bare `git …` to `rtk git …`)"
          : '';
        log(
          'error', 'GITHUB_TOKEN is masked in this sandbox (sandbox.credentials.envVars), and excludedCommands lacks ' +
            missingGitExclusions.map(e => `'${e}'`).join(' and ') + rtkReason +
            ' — the agent would have no working fallback for push, fetch, clone, or pull. Add them to ' +
            'excludedCommands in one of your settings.json files, or remove the GITHUB_TOKEN mask entry.',
        );
        process.exit(1);
      }
      if (!settings.claudeFragmentsDir) {
        abortGithubEnabledWithoutFragments();
      }
    }
    if (settings.claudeFragmentsDir) {
      generateClaudeLocalMdOrExit(settings.claudeFragmentsDir, {
        github,
        githubMasked,
        gcp: context.gcpToken !== undefined,
        rtk,
      });
    }
    ensureClaudeStubDirs();
    ensureGitignoreStubs();
    ensureClaudeSandboxSetting(true, log);
    await ensureDefaultEffortLevel(log);
    ensureDefaultModel(settings.defaultClaudeModel, log);
    ensureProjectSettingsJson();
    ensureUserSafeChainReadAccess();
    sessionHooks = await notifyHooks(settings);
  },
  buildLaunchArgs: (context): string[] => [
    ...buildFlagSettingsArgs(context.credentialEnv, context.writableDirs, sessionHooks),
    ...(context.systemInstructionText
      ? ['--append-system-prompt', context.systemInstructionText]
      : []),
    ...context.args.rest,
  ],
  // Claude Code runs the bwrap shim (src/bin/bwrap) through the root-owned stub
  // that prepareLaunch verified, because the stub's folder comes first on PATH.
  // It precedes BIN_DIR, whose own bwrap Claude Code skips as user-writable but
  // would take if its check of the PATH folders failed. REAL_BWRAP points the
  // shim at the genuine bwrap and tells it the session is safe-agent-cli's:
  // without it the shim passes the arguments through unchanged. git-sandboxed is
  // found on PATH, which survives Claude Code's shell-snapshot re-sourcing inside
  // each sandboxed command (that clobbers any PATH set via bwrap args, but not
  // this one, since it is part of the snapshot's own captured PATH).
  buildSpawnEnv: (context) => {
    const realBwrap = resolveRealBwrap();
    chmodSync(BWRAP_SHIM, 0o755);
    chmodSync(join(BIN_DIR, 'git-sandboxed'), 0o755);
    const stubDir = bwrapStubDir(realpathSync(BWRAP_SHIM));

    return {
      PATH: `${stubDir}:${BIN_DIR}:${process.env['PATH'] ?? ''}`,
      REAL_BWRAP: realBwrap,
      ...(context.launchLogFile !== undefined && {
        [LAUNCH_LOG_ENV]: context.launchLogFile,
        CLAUDE_CODE_PLUGIN_DIRS: [process.env['CLAUDE_CODE_PLUGIN_DIRS'], LAUNCH_LOG_PLUGIN_DIR]
          .filter((dir): dir is string => Boolean(dir))
          .join(':'),
      }),
    };
  },
};
