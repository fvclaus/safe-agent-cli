# safe-agent-cli

## Runtime

MUST use **bun** for all package management and script execution. NEVER use npm, pnpm, npx, or node directly.

- Install dependencies: `bun install`
- Run scripts: `bun run <script>`
- Claude entrypoint: `bun src/commands/claude-code.tsx`
- Codex entrypoint: `bun src/commands/codex.tsx`
- Add packages: `bun add <pkg>`

## Architecture

- [src/launcher/safe-agent-cli.tsx](src/launcher/safe-agent-cli.tsx)
  Shared CLI parsing, prompting, integration composition, cleanup, and final process launch.
- [src/integrations/github.ts](src/integrations/github.ts)
  Owns GitHub CLI flags and GitHub credential setup.
- [src/integrations/gcp.ts](src/integrations/gcp.ts)
  Owns GCP CLI flags and GCP impersonation setup.
- [src/adapters/claude-code.ts](src/adapters/claude-code.ts)
  Owns Claude-specific behavior such as `.claude/settings*.json` handling, `bwrap` wiring, and Claude launch args.
- [src/bwrap-stub.ts](src/bwrap-stub.ts)
  Claude Code runs the first `bwrap` on PATH that only root can change (the file and every folder up to `/`
  root-owned, writable by nobody else), so it reaches the `src/bin/bwrap` shim through a root-owned stub,
  `/opt/safe-agent-cli/<checkout path>/bwrap`, that execs it. The adapter puts the stub's folder first on PATH
  for its own sessions only; nothing else on the machine runs it. Every `safe-claude-code` launch stops with an
  `ERROR:` and the `sudo` commands that install the stub unless it is root-only with the expected content, and
  also while a managed settings document sets (or, unparseable, may set) `sandbox.bwrapPath`, which Claude Code
  would run instead. Before that, the launch removes its own drop-in `managed-settings.d/safe-agent-cli.json`
  with `sudo rm` when it holds `sandbox.bwrapPath` alone and a terminal is attached (any other document is left
  alone and reported). The shim rewrites only when `REAL_BWRAP` is set, which the adapter does for its own
  sessions; otherwise it passes the arguments through.
- [src/real-bwrap.ts](src/real-bwrap.ts)
  The genuine `bwrap` is the first ELF binary named `bwrap` on PATH; a shim (any checkout's) is a script and is
  never taken for it, and the shim refuses to exec a `REAL_BWRAP` that is a script.
- [src/claude-sandbox-setting.ts](src/claude-sandbox-setting.ts)
  Shared helper that forces `sandbox.enabled` in the project's (host-side) `.claude/settings.local.json`. Used
  with `true` by the bwrap adapter and `false` by `sbx-claude-code` — see the sbx adapter section below for why
  this is a host-side write, not a write into the sandbox container.
- [src/default-model.ts](src/default-model.ts), [src/default-effort-level.ts](src/default-effort-level.ts)
  Seed a default `model` and `effortLevel` into the project's `.claude/settings.local.json` — see
  "Project defaults" below.
- [src/launch-log.ts](src/launch-log.ts), [src/launch-log-plugin/](src/launch-log-plugin/)
  Every pre-launch status line goes through the shared `log`, which still prints to stderr and keeps a copy.
  The copy is written to a launch-log file that a Claude Code mod shows inside the session — see "Launch log"
  below. [src/sbx/launch-log.ts](src/sbx/launch-log.ts) installs the mod and the log into an sbx container.
- [src/adapters/codex.ts](src/adapters/codex.ts)
  Owns Codex-specific launch args and config mapping.
- [src/commands/claude-code.tsx](src/commands/claude-code.tsx), [src/commands/codex.tsx](src/commands/codex.tsx)
  Thin public entrypoints.
- [bin/safe-claude-code](bin/safe-claude-code), [bin/safe-codex](bin/safe-codex)
  Shell wrappers intended for PATH-based local installation.
- [src/bin/git-sandboxed](src/bin/git-sandboxed) (symlinked at [bin/git-sandboxed](bin/git-sandboxed))
  GITHUB_TOKEN-authenticated `git` wrapper for use inside the sandbox — lives in `src/bin` alongside the `bwrap`
  shim so it rides the same PATH entry (see `buildSpawnEnv` in `src/adapters/claude-code.ts`); the `bin/` symlink
  makes it reachable the same way outside the sandbox, e.g. for local testing.

When refactoring, keep agent-specific logic out of the shared launcher whenever possible. Shared code should handle orchestration; adapters and integrations should own provider-specific behavior.

## Design principle: no hardcoded user/host-specific content

This tool runs for every user, on every machine — never hardcode a path, username,
or piece of config that's specific to one person's setup (e.g. a particular
person's notification hook wiring, a fixed host path under their home directory).
User-specific behavior belongs in files the user supplies themselves (e.g.
`~/.claude/settings.json`, or `~/.claude/settings-sbx.json` for sbx-specific
hooks); safe-agent-cli only reads and merges what's there — it never ships or
assumes the content. See the Sandbox Harness section below for the existing
precedent (`.claude/settings*.json`, no hardcoded paths beyond mandatory Git
safety denies).

## sbx adapter (`sbx-claude-code`)

Separate from `safe-claude-code`'s bwrap-based (`proxy`) isolation — long-term
merge intended, deferred until the shape of both is less fuzzy. Orchestrates a
user-supplied sandbox script (e.g. `claude-generic.sh`, passed via
`--generic-script`, no default) through `build` → generate `CLAUDE.local.md`
(isolation `sbx`) → merge `~/.claude/settings-sbx.json`'s `hooks` into the
sandbox's in-container `~/.claude/settings.json` (via `sbx cp`, preserving
every other key Claude Code itself already wrote there) → the launch command.
See `src/sbx/`.

Only `build` and `resolve-name` are part of the generic script's contract —
both are needed by the orchestrator itself. The final launch step is whatever
the caller passes after `--` (e.g. `-- run`), passed through verbatim, so no
command name is assumed to exist on the script. It's required: there is no
default launch command.

Switches after the launch command name are forwarded to `build` only;
`resolve-name` is called without switches. A switch that changes *which* sandbox
is meant — `claude-generic.sh`'s `--clone` — would make us build and inject hooks
into one sandbox and launch another, so `--clone` is rejected with an error.

`~/.claude/settings-sbx.json` is user-authored and required (hard error if
missing/malformed) — safe-agent-cli never ships or assumes its content, per
the design principle above.

Before `build` runs, the project dir is scanned for symlinks whose target
lives outside it (e.g. `.env` -> a real secrets file under `$HOME`) — sbx only
mounts the project dir, so such a symlink would otherwise dangle. A relative
target is first resolved against the directory holding the symlink: one that
stays inside the project needs nothing, one that leaves it is handled like an
absolute target. That relies on sbx mounting the project and every extra mount
at its host path, which holds for directly mounted workspaces but not in
`--clone` mode (the agent works in a private clone at a path of sbx's
choosing), where such a link can still dangle — a known limitation, not
detected, since `--clone` is a switch of the user's generic script. A target
that does not exist on the host aborts the launch. All not-yet-approved (sandbox, source, target) triples are
shown together in one keyboard checklist (`src/sbx/symlink-approval-prompt.tsx`), all unchecked at first;
unchecked ones are declined for this launch only, and without a terminal all are declined with a `WARNING:`. An
approval lives under `sbxSymlinkApprovals` in the local state file (see "Local state" below) and
is invalidated if the target changes. `sbx create` only accepts directory
workspaces, so approved targets are routed by kind: a directory is passed to
`build` as `--bind-mount <path>` (live, two-way); a file is pushed in via
`sbx cp` once the sandbox exists (one-way, redone every launch, listed in
CLAUDE.local.md) rather than bind-mounting its parent dir, which would leak
every sibling in it. See `src/sbx/symlink-scan.ts`,
`src/sbx/symlink-approvals.ts`, `src/sbx/symlink-mounts.ts`,
`src/sbx/symlink-copy.ts`. Default excludes (`node_modules`, `.git`, `dist`,
`build`, `.next`, `target`, `vendor`) extend via `sbxSymlinkScanExcludeDirs`
in `~/.config/safe-agent-cli/settings.json`.

Skills reach the sandbox through sbx's own machine-wide skill store (filled by `sbx skills import`, shared by
every sandbox), never through a copy by this tool. Each launch compares the store (path from `sbx skills ls
--json`) with `~/.claude/skills` the way the import reads it (top-level symlinks followed, symlinks inside a
skill skipped, a skill `~/.agents/skills` also has left out) and logs a `WARNING:` naming missing or differing
skills with `sbx skills import --force` as the fix; store-only skills are not reported. See
`src/sbx/skill-store-drift.ts`.

```bash
sbx-claude-code --generic-script ~/workspace/infrastructure/sbx/claude-generic.sh -- run
```

Every launch path (bwrap and sbx alike) forces `sandbox.enabled` in the project's (host-side)
`.claude/settings.local.json` on start, via the shared `ensureClaudeSandboxSetting` helper — `true`
for the bwrap adapter, `false` for `sbx-claude-code`, since Claude Code's own bwrap sandbox running
again inside the already-isolated sbx container is redundant and can conflict. This is a host-side
file, bind-mounted into the sandbox by the generic script, not a file that needs reconstructing
inside the container.

## Project defaults

Claude Code saves `/model` and `/effort` picks in the global `~/.claude/settings.json` (`/effort` per model,
under `modelSettings.<model>.effortLevel`), where they leak into every other project. Both Claude launch paths
(bwrap and sbx) therefore seed the project's (host-side) `.claude/settings.local.json`, which takes precedence:

- [src/default-model.ts](src/default-model.ts) writes `model` from `defaultClaudeModel` in
  `~/.config/safe-agent-cli/settings.json` — verbatim, no list of known models. Unset means nothing is written.
  Seeded once: a `model` already in `settings.local.json`, seeded or hand-set, is never changed. Only
  `settings.local.json` is consulted — a `model` in the checked-in `.claude/settings.json` does not prevent
  seeding.
- [src/default-effort-level.ts](src/default-effort-level.ts) copies the top-level `effortLevel` of
  `~/.claude/settings.json` as the top-level `effortLevel` of `settings.local.json`. `/effort` never writes that
  global key, so it is the user's stable default; Claude Code ignores it in the user file for current models but
  honors it in the project file, for every model, above the per-model levels `/effort` saves globally. A missing
  global `effortLevel` is an `ERROR:`. The first copy is silent. When the project has a different top-level
  value or any per-model `effortLevel` (which would override the top-level one within the same file), a keyboard
  prompt ([src/default-effort-level-prompt.tsx](src/default-effort-level-prompt.tsx)) offers `y` (set the
  top-level value, delete the per-model `effortLevel` keys and entries left empty), `n` (keep, remember) and
  Esc/Ctrl+C (abort). A `n` is stored under `declinedEffortLevelUpdates` in the local state file, keyed by launch
  folder with the refused global value: no question, no log line until that value changes. Without a terminal
  nothing changes.

Every write to that file goes through `updateClaudeLocalSettings`
([src/claude-local-settings.ts](src/claude-local-settings.ts)), which keeps all other keys and leaves the file
untouched when nothing changes.

## Launch log

Claude Code's fullscreen renderer uses the alternate screen buffer, which hides everything printed before it
starts. The launcher therefore keeps printing its status lines to stderr as before (a failed launch must stay
readable in the terminal) and additionally hands them to a Claude Code mod, `src/launch-log-plugin/`:

- Only in fullscreen: in the default renderer the mod does nothing (scrollback already holds the output).
- Lines are classified by their `OK:` / `WARNING:` / `ERROR:` / `INFO:` / `SKIP:` / `>>` prefix. The generic
  script's `build` output is shown live (so its prompts stay answerable) and also goes into the log after its `>>` line
  (classified the same way); the launch command's output and the Ink prompt screens are not part of it.
- With a warning the pane takes focus and stays until dismissed (Esc); without one it takes no focus and closes
  after 30 seconds. When the terminal is too narrow for a pane to open on its own, a one-line hint above the
  prompt stands in.
- The mod marks the log file `consumed` after showing it, so a log is never shown twice. If the mod cannot run
  (old Claude Code, untrusted folder, managed settings), nothing extra happens.
- bwrap: the launcher writes the log into a temp dir and sets `CLAUDE_CODE_PLUGIN_DIRS` and
  `SAFE_AGENT_CLI_LAUNCH_LOG` in claude's environment. sbx: the plugin is copied into the container's
  `~/.claude/safe-agent-cli/launch-log-plugin/`, which the settings merge adds to `env.CLAUDE_CODE_PLUGIN_DIRS`
  in the in-container `~/.claude/settings.json` (Claude Code reads that variable from the user settings' `env`
  block too), and the log to `~/.claude/safe-agent-cli/launch-log.json`, the mod's fallback when the env var is
  unset. `~/.claude/skills` is not used: sbx mounts its shared skill store there. Only the files in
  `LAUNCH_LOG_PLUGIN_FILES` are copied, and the install is the last step before the launch command: nothing may
  `log` after it. Copies into the sandbox go through [src/sbx/copy-into-home.ts](src/sbx/copy-into-home.ts), which
  copies a named staged directory (never the `<dir>/.` form, which `sbx cp` nests one level deeper), hands
  ownership back to the sandbox user with `sudo chown`, and fails the launch if an expected file is missing.

Since only warnings are worth interrupting for, anything that should stop a launch is an `ERROR:` that exits.
`WARNING:` is reserved for what a launch can continue past: a global `~/.claude/CLAUDE.md`, a slow symlink
scan, and notices that are followed by an interactive prompt anyway.

## Generated CLAUDE.local.md of other folders

Claude Code loads `CLAUDE.local.md` from every folder above the working directory, and from subfolders once the
agent works in them. A file this tool generated for another launch folder would mix that launch's instructions
into the session, so every entrypoint (`safe-claude-code`, `safe-codex`, `sbx-claude-code`) runs
[src/generated-claude-md-check.ts](src/generated-claude-md-check.ts) as its first step, before anything is
written. It looks at every parent folder up to `/` and runs `find . -name CLAUDE.local.md` below (no skip list,
symlinks not followed). A file counts when it contains `GENERATED_CLAUDE_LOCAL_MD_MARKER`; hand-written files and
the launch folder's own file don't. Neither does a file whose deepest containing worktree (per `git worktree
list`) is a worktree of the same repo other than the launch folder's own, so a linked worktree nested in the
main one and the main one don't flag each other. Hits are listed in a keyboard prompt
([src/generated-claude-md-prompt.tsx](src/generated-claude-md-prompt.tsx)), each with the pid of a running session
that holds its folder's session lock, and the only ways out are `d` (delete them all, then launch) and abort
(Esc/n/q/Ctrl+C); Enter does nothing. Without a terminal the launch stops with an `ERROR:` and an `rm` command.
There is no skip option. Errors `find` reports (e.g. unreadable folders) are a `WARNING:`.

## Claude update

`safe-claude-code` runs `claude update` first in `prepareLaunch`
([src/claude-update.ts](src/claude-update.ts)) and puts its output in the launch log. A failing or
unspawnable update is a `WARNING:`, not a stop. It runs at most once per local calendar day: a
successful update (exit 0, nothing else) records `lastClaudeUpdate` in the local state file, and a
later launch on the same day logs a `SKIP:` line instead. `--skip-update` skips it entirely, e.g. when
a wrapper already updates Claude. `sbx-claude-code` does not run it: Claude runs inside the
container, where the host's `claude` is not the one being launched.

## Local state

[src/local-state.ts](src/local-state.ts) owns `$XDG_CONFIG_HOME/safe-agent-cli/state.json` (default
`~/.config/safe-agent-cli/`): machine- and user-local state, never synced, unlike `settings.json` next
to it. Each feature owns one top-level key (`lastClaudeUpdate`, `sbxSymlinkApprovals`,
`declinedEffortLevelUpdates`); a write
re-reads the file and replaces only its own key, keeping all others, unknown ones included. A
malformed file is moved to `state.json.bak` with a `WARNING:` and replaced — never a stop. The
obsolete `sbx-symlink-approvals.json` is deleted when the approvals load, without carrying it over.

## Settings validation

Every Claude launch path (bwrap and sbx) runs `verifyClaudeSettingsOrExit`
([src/claude-settings-validation.ts](src/claude-settings-validation.ts)) before
anything else touches the settings files. It checks `~/.claude/settings.json`,
the project's `.claude/settings.json` and `.claude/settings.local.json` — plus
`~/.claude/settings-sbx.json` under `sbx-claude-code` — for JSON syntax and
against the schemastore schema (`https://json.schemastore.org/claude-code-settings.json`).
Strict by default: a syntax error, a schema violation, or a failed schema fetch
aborts the launch. `--skip-settings-schema` skips the schema step entirely (no
version check, no fetch, no cache; syntax still checked) — the way out when
offline. There is no ignore list. `safe-codex` doesn't read Claude settings and
has no such check.

The schema is cached per installed Claude version
([src/claude-settings-schema-cache.ts](src/claude-settings-schema-cache.ts)) in
`$XDG_CACHE_HOME/safe-agent-cli/claude-settings-schema.json` (default `~/.cache/`),
latest version only, as fetched (the overlay is applied after reading). The key
is the first token of the host's `claude --version`, read after `claude update`;
`sbx-claude-code` uses the host's version too. When the version matches, the cached schema is used
without a fetch; otherwise it is fetched and cached once the overlay applies and
it compiles — a violation doesn't prevent the write, and a failed validation
never triggers a second fetch. A missing, malformed or no-longer-compiling cache
is a silent miss. A failed fetch is an `ERROR:` even when a schema for an older
version is cached. When the version can't be determined, the schema is fetched
live without touching the cache, with an `INFO:` line saying why. The `OK:` line
names the source (`cached for Claude X`, `fetched for Claude X`, `fetched live`).

When the schemastore schema lags behind Claude Code's documented settings, the
fix goes into [src/claude-settings-schema-overlay.ts](src/claude-settings-schema-overlay.ts):
it replaces the lagging subtree with one written from
`https://code.claude.com/docs/en/settings-reference.md` before validation. Never
loosen or skip validation to work around the lag. Its test fails once the
checked-in schema copy accepts the documented examples unpatched — then drop
that subtree from the overlay.

Adapter-only boolean switches like this one are declared via `AgentAdapter.flags`
rather than in the shared launcher's option set.

Tests run offline against a checked-in copy of the schema,
[test/fixtures/claude-code-settings.schema.json](test/fixtures/claude-code-settings.schema.json);
refresh it by hand.

## IMPORTANT: Testing changes

**You are running without the real agent sandbox. You MUST test every change before reporting it as complete.**

Minimum checks for normal refactors:

- `bun run typecheck`
- `bun src/commands/claude-code.tsx --help`
- `bun src/commands/codex.tsx --help`

If you touch the PATH wrappers, also run:

- `./bin/safe-claude-code --help`
- `./bin/safe-codex --help`

If you touch sandbox behavior, run the harness as well.

## Sandbox Harness

The harness in [scripts/test-sandbox.ts](scripts/test-sandbox.ts) mirrors the shared launcher setup (GCP/GitHub env setup plus `bwrap` sandboxing) but runs an arbitrary command instead of launching Claude or Codex.

Running this nested inside a session safe-agent-cli itself launched can make `which bwrap` find a shim (this checkout's or another's, already ahead on PATH) instead of the real binary. `src/real-bwrap.ts` takes only an ELF binary, and `src/bin/bwrap` independently refuses to exec a `REAL_BWRAP` that is a script — a shim exec'ing a shim would otherwise recurse, growing its argument list without bound until memory is exhausted and the host crashes. Still **never** add this (or any `bwrap`-invoking command) to a Claude Code `excludedCommands` entry — that runs it unsandboxed, a separate, still-real risk independent of the above.

Examples:

```bash
bun scripts/test-sandbox.ts bash
bun scripts/test-sandbox.ts --gh "gh auth status"
bun scripts/test-sandbox.ts --gcp --project my-project "gcloud projects list"
```

The harness accepts the same integration flags as the shared launcher: `--gcp`, `--google-cloud`, `--gh`, `--github`, and `--project`.

Sandbox filesystem policy is read from `~/.claude/settings.json` and merged with project `.claude/settings.json` / `.claude/settings.local.json`. No paths are hardcoded in the harness beyond mandatory Git safety denies.

## CI

TypeScript checking runs in GitHub Actions via [.github/workflows/tsc.yml](.github/workflows/tsc.yml).
