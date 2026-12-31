# safe-agent-cli

## Runtime

Use **bun** for all package management and script execution, not npm, pnpm, npx, or node: the code uses Bun-only APIs such as `bun:sqlite`.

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
  Forces `sandbox.enabled` in the project's `.claude/settings.local.json`: `true` for the bwrap adapter, `false`
  for both sbx launch paths (the microVM already isolates Claude Code; its own sandbox would nest inside it).
- [src/default-model.ts](src/default-model.ts), [src/default-effort-level.ts](src/default-effort-level.ts)
  Seed a default `model` and `effortLevel` into the project's `.claude/settings.local.json` — see
  "Project defaults" below.
- [src/reporting/](src/reporting/)
  What a launch does, as events, and the sinks that show them — see "Reporting" below.
- [src/run-command.ts](src/run-command.ts)
  Runs external commands from an argv array without blocking. Code that runs under live progress uses it rather than
  `spawnSync`, which freezes the display, except for local queries of a few milliseconds.
- [src/launch-log.ts](src/launch-log.ts), [src/launch-log-plugin/](src/launch-log-plugin/)
  Every pre-launch status line goes through the shared `log`, which reports it as an event and keeps a copy.
  The copy is written to a launch-log file that a Claude Code mod shows inside the session — see "Launch log"
  below.
- [src/worktrees/](src/worktrees/)
  Lists the repository's dangling worktrees on every launch and deletes the chosen ones — see "Dangling
  worktrees" below.
- [src/checklist.ts](src/checklist.ts)
  Key handling of the checklist prompts (dangling worktrees, project symlinks).
- [src/adapters/codex.ts](src/adapters/codex.ts)
  Owns Codex-specific launch args and config mapping.
- [src/commands/claude-code.tsx](src/commands/claude-code.tsx), [src/commands/codex.tsx](src/commands/codex.tsx)
  Thin public entrypoints.
- [src/sbx/da-sbx-extension.ts](src/sbx/da-sbx-extension.ts)
  The host preparation of an sbx launch as an extension of the infrastructure repo's claude-sbx launcher — see
  [.claude/rules/sbx.md](.claude/rules/sbx.md).
- [src/notify/](src/notify/)
  Desktop notifications for both Claude launch paths — see
  [.claude/rules/notifications.md](.claude/rules/notifications.md).
- [src/commands/sbx-claude-code.ts](src/commands/sbx-claude-code.ts)
  The sbx host preparation, then its own sbx lifecycle ([src/sbx/lifecycle/](src/sbx/lifecycle/)) — see
  [.claude/rules/sbx.md](.claude/rules/sbx.md).
- [bin/safe-claude-code](bin/safe-claude-code), [bin/safe-codex](bin/safe-codex),
  [bin/sbx-claude-code](bin/sbx-claude-code)
  Shell wrappers intended for PATH-based local installation.
- [src/bin/git-sandboxed](src/bin/git-sandboxed) (symlinked at [bin/git-sandboxed](bin/git-sandboxed))
  GITHUB_TOKEN-authenticated `git` wrapper for use inside the sandbox — lives in `src/bin` alongside the `bwrap`
  shim so it rides the same PATH entry (see `buildSpawnEnv` in `src/adapters/claude-code.ts`); the `bin/` symlink
  makes it reachable the same way outside the sandbox, e.g. for local testing.

When refactoring, keep agent-specific logic out of the shared launcher whenever possible. Shared code should handle orchestration; adapters and integrations should own provider-specific behavior.

How sbx launches and desktop notifications work is in [.claude/rules/](.claude/rules/); each file there loads when you
open a file it covers. Read it yourself when a task concerns that area without opening one.

## Design principle: no hardcoded user/host-specific content

This tool runs for every user, on every machine — never hardcode a path, username,
or piece of config that's specific to one person's setup (e.g. a particular
person's notification hook wiring, a fixed host path under their home directory).
User-specific behavior belongs in files the user supplies themselves (e.g.
`~/.claude/settings.json`, or claude-sbx's `~/.config/da-sbx/config.json`, or the `sbx*` keys of `~/.config/safe-agent-cli/settings.json` that
`sbx-claude-code` reads); safe-agent-cli only reads and merges what's there —
it never ships or assumes the content. See the Sandbox Harness section below for the existing
precedent (`.claude/settings*.json`, no hardcoded paths beyond mandatory Git
safety denies).

## Project defaults

Claude Code saves `/model` and `/effort` picks in the global `~/.claude/settings.json` (`/effort` per model,
under `modelSettings.<model>.effortLevel`), where they leak into every other project. Both Claude launch paths
(bwrap and sbx) therefore seed the project's (host-side) `.claude/settings.local.json`, which takes precedence
(under sbx it is the same file: the project is mounted at its host path):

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

## Reporting

Code reports what happens through [src/reporting/events.ts](src/reporting/events.ts) and never prints: `log` lines,
`stage`/`step` (start, end, duration), a subprocess's output (`runReported`), a prompt or another program taking the
terminal (`withTerminal`, `handOver`). One display shows the events and other sinks receive them too (the copy for the
launch-log mod, a log file):

- `plainSink` ([src/reporting/plain.ts](src/reporting/plain.ts)): labeled lines on stderr. The only display of
  `safe-claude-code` and `safe-codex`, which have no stages.
- `liveProgressSink` ([src/reporting/live-progress.ts](src/reporting/live-progress.ts)): one row per stage, the running
  one opened into its steps, redrawn in place, with the warnings below. `sbx-claude-code` uses it on a terminal, unless
  `NO_COLOR`, `TERM=dumb` or `SAFE_AGENT_CLI_PLAIN_LOG=1` is set. It knows no stage by name. `INFO:`, `OK:` and `SKIP:`
  lines don't appear in it, so whatever the user must see is a `WARNING:` or an error.
- `fileSink`: `sbx-claude-code` writes every line, subprocess output included, to
  `$XDG_STATE_HOME/safe-agent-cli/sbx/launches/<sandbox>.log`, afresh on each launch.

Under live progress a stray `console.log` breaks the drawing, and every prompt must run inside `withTerminal`, which
stops the drawing and holds back what other steps report until the prompt is gone.

## Launch log

Claude Code's fullscreen renderer uses the alternate screen buffer, which hides everything printed before it
starts. The launcher therefore prints its status lines to stderr (a failed launch must stay readable in the
terminal) and also hands them to a Claude Code mod, `src/launch-log-plugin/`:

- Only in fullscreen: in the default renderer the mod does nothing (scrollback already holds the output).
- `log(level, msg)` starts every line of `msg` with its level's label, so no line goes without one: `OK:`
  (green), `WARNING:` (yellow), `ERROR:` (red), `INFO:` (blue) or `SKIP:` (gray), the same colors in the terminal
  and in the mod's pane. A command to copy is one line (see the clipboard below). Help text goes to stdout without labels. The Ink prompt
  screens are not part of the log.
- With a warning the pane takes focus and stays until dismissed (Esc); without one it takes no focus and closes
  after 30 seconds. When the terminal is too narrow for a pane to open on its own, a one-line hint above the
  prompt stands in.
- The mod marks the log file `consumed` after showing it, so a log is never shown twice. If the mod cannot run
  (old Claude Code, untrusted folder, managed settings), nothing extra happens.
- bwrap: the launcher writes the log into a temp dir and sets `CLAUDE_CODE_PLUGIN_DIRS` and
  `SAFE_AGENT_CLI_LAUNCH_LOG` in claude's environment. `sbx-claude-code` copies the mod into the sandbox's
  `~/.claude/safe-agent-cli/launch-log-plugin/`, pushes the log right before `sbx run` and passes both via
  `sbx run -e`. Through claude-sbx the extension copies the mod in and pushes claude-sbx's launch log (see
  `.claude/rules/sbx.md`).

Since only warnings are worth interrupting for, anything that should stop a launch is an `ERROR:` that exits.
`WARNING:` is for anything a launch can continue past, e.g. a failed `claude update`, unavailable desktop
notifications or a slow symlink scan.

A command the user has to run to fix an aborted launch is logged on its own line with `log('error', cmd, {
command: true })` (a thrown `ErrorWithFixCommands` carries them to the entrypoint's `logFatal`). When the process
exits with a nonzero code in a terminal, it asks `Copy the command above to the clipboard? [y/N]` (Bun's
synchronous `confirm`, since it runs in the `exit` handler; without a terminal nothing is asked or copied). On yes,
those commands are copied to the clipboard, one per line, and an `INFO:` line says so (`src/clipboard.ts`: `pbcopy`
on macOS, else `wl-copy` under Wayland, then `xclip` or `xsel` under X11); a failed copy is a `WARNING:` naming the
reason.

## Generated CLAUDE.local.md of other folders

Claude Code loads `CLAUDE.local.md` from every folder above the working directory, and from subfolders once the
agent works in them. A file this tool generated for another launch folder would mix that launch's instructions
into the session, so every entrypoint (`safe-claude-code`, `safe-codex`, both sbx launch paths) runs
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

## Dangling worktrees

Every entrypoint runs `resolveDanglingWorktrees`
([src/worktrees/dangling-worktrees.ts](src/worktrees/dangling-worktrees.ts)): the shared launcher after the
GitHub setup, whose PAT `gh` uses, and the sbx host steps after the GitHub check, with the host's own `gh`
login. It does nothing without a terminal, without a github.com `origin` or without a linked worktree besides
the launch folder's own. There is no off switch. `gh` missing, logged out or failing is an `ERROR:`.

- **Lookup** ([src/worktrees/github-lookup.ts](src/worktrees/github-lookup.ts)): GraphQL through `gh`, since git
  sees neither squash merges nor, without a prune, deleted branches. Pull requests are looked up in `origin`'s
  repository only, not in the parent of a fork.
- **Listed**: a branch with a merged pull request that contains one of the branch's own (first-parent) commits,
  unless GitHub still has the branch with other commits; a branch that has an upstream or a tracking ref on
  `origin` but no longer exists on GitHub; every worktree on a detached `HEAD`. Not listed: never-pushed
  branches, branches with an open pull request, the default branch.
- **Losses**: uncommitted changes, and commits that are not in the default branch, the merged pull request, a
  branch GitHub has at the commit we know, or a local branch that isn't listed itself. Such an entry is
  `space-only`: `a` skips it. Ignored files are named but are no loss.
- **In use** (`fixed`, can't be checked): locked, another worktree inside it, a running session per Claude Code's
  registry `~/.claude/sessions/` ([src/claude-sessions.ts](src/claude-sessions.ts); the messaging hubs add the
  sandboxes' sessions) or per our session lock. When every entry is in use, `SKIP:` lines replace the prompt.
- **Deletion** checks each worktree again first and keeps one that changed or came into use, uses `--force` only
  for uncommitted changes that were shown, then deletes the branch with `git branch -D`. A failure is a
  `WARNING:`. Kept worktrees are not remembered.

## Claude update

`safe-claude-code` runs `claude update` first in `prepareLaunch`
([src/claude-update.ts](src/claude-update.ts)) and puts its output in the launch log. A failing or
unspawnable update is a `WARNING:`, not a stop. It runs at most once per local calendar day: a
successful update (exit 0, nothing else) records `lastClaudeUpdate` in the local state file, and a
later launch on the same day logs a `SKIP:` line instead. `--skip-update` skips it entirely, e.g. when
a wrapper already updates Claude. Neither sbx launch path runs it on the host: Claude runs inside the
container, where the host's `claude` is not the one being launched. `sbx-claude-code` runs `claude update`
inside the sandbox instead, by the same once-a-day rule, recorded per sandbox (`--skip-update` skips it).

## Local state

[src/local-state.ts](src/local-state.ts) owns `$XDG_CONFIG_HOME/safe-agent-cli/state.json` (default
`~/.config/safe-agent-cli/`): machine- and user-local state, never synced, unlike `settings.json` next
to it. Each feature owns one top-level key (`lastClaudeUpdate`, `sbxProjectSymlinkApprovals`,
`declinedEffortLevelUpdates`, `microphoneSharing`); a write
re-reads the file and replaces only its own key, keeping all others, unknown ones included. A
malformed file is moved to `state.json.bak` with a `WARNING:` and replaced — never a stop. The
obsolete `sbx-symlink-approvals.json` and the obsolete `sbxSymlinkApprovals` key (approvals per sandbox name)
are deleted when the approvals load, without carrying them over.

## Settings validation

Every Claude launch path (bwrap and sbx) runs `verifyClaudeSettings`
([src/claude-settings-validation.ts](src/claude-settings-validation.ts)) before
anything else touches the settings files. It checks `~/.claude/settings.json`,
the project's `.claude/settings.json` and `.claude/settings.local.json` for JSON syntax and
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
both sbx launch paths use the host's version too. When the version matches, the cached schema is used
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

## Testing changes

Test every change before reporting it as complete. Type checking and `--help` never start a sandbox, so they don't cover sandbox behavior.

Minimum checks for normal refactors:

- `bun run typecheck`
- `bun run test`
- `bun src/commands/claude-code.tsx --help`
- `bun src/commands/codex.tsx --help`
- `bun src/commands/sbx-claude-code.ts --help`

If you touch the PATH wrappers, also run:

- `./bin/safe-claude-code --help`
- `./bin/safe-codex --help`
- `./bin/sbx-claude-code --help`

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

The harness accepts these flags of the shared launcher: `--gcp`, `--google-cloud`, `--gh`, `--github`, and `--project`. It has no `--service-account` (it always impersonates `claude-code@<project>`) and no project prompt, so `--gcp` needs `--project`.

Sandbox filesystem policy is read from `~/.claude/settings.json` and merged with project `.claude/settings.json` / `.claude/settings.local.json`. No paths are hardcoded in the harness beyond mandatory Git safety denies.

## CI

GitHub Actions runs on every push and pull request: type checking via [.github/workflows/tsc.yml](.github/workflows/tsc.yml) and the unit tests via [.github/workflows/test.yml](.github/workflows/test.yml).
