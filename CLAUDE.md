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
  Forces `sandbox.enabled` in the project's `.claude/settings.local.json`: `true` for the bwrap adapter, `false`
  for both sbx entrypoints (the microVM already isolates Claude Code; its own sandbox would nest inside it).
- [src/default-model.ts](src/default-model.ts), [src/default-effort-level.ts](src/default-effort-level.ts)
  Seed a default `model` and `effortLevel` into the project's `.claude/settings.local.json` — see
  "Project defaults" below.
- [src/launch-log.ts](src/launch-log.ts), [src/launch-log-plugin/](src/launch-log-plugin/)
  Every pre-launch status line goes through the shared `log`, which still prints to stderr and keeps a copy.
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
  "sbx launches through claude-sbx" below.
- [src/notify/](src/notify/)
  Desktop notifications for both Claude launch paths — see "Desktop notifications" below.
- [src/commands/sbx-claude-code.ts](src/commands/sbx-claude-code.ts)
  The sbx host preparation, then its own sbx lifecycle ([src/sbx/lifecycle/](src/sbx/lifecycle/)) — see
  "sbx launches with the built-in lifecycle" below.
- [bin/safe-claude-code](bin/safe-claude-code), [bin/safe-codex](bin/safe-codex),
  [bin/sbx-claude-code](bin/sbx-claude-code)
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
`~/.claude/settings.json`, or claude-sbx's `~/.config/da-sbx/config.json`, or the `sbx*` keys of `~/.config/safe-agent-cli/settings.json` that
`sbx-claude-code` reads); safe-agent-cli only reads and merges what's there —
it never ships or assumes the content. See the Sandbox Harness section below for the existing
precedent (`.claude/settings*.json`, no hardcoded paths beyond mandatory Git
safety denies).

## sbx host steps

Separate from `safe-claude-code`'s bwrap-based (`proxy`) isolation. Both sbx launch paths, `sbx-claude-code` and
claude-sbx with the extension (below), prepare the project on the host first (`src/sbx/host-steps.ts`), with
no sandbox, sandbox name or image, in this order: the check for `CLAUDE.local.md` files generated for other
folders, settings validation, the GitHub check, the dangling worktrees (see "Dangling worktrees"),
`sandbox.enabled: false` (see `src/claude-sandbox-setting.ts`),
`effortLevel` and `model` seeding (see "Project defaults"), with `checkRtk` the rtk minimum version check
(`verifyRtkVersion` in `src/rtk.ts`), whether rtk goes into the sandbox (below), the symlink scan,
`CLAUDE.local.md` generation (isolation `sbx`; `gcp` is false, since sbx sandboxes have none; `rtk` is whether rtk
goes in), and the skill store check. A
launch that must stop throws. They write into the folder Claude starts in: the launch folder for
`sbx-claude-code`, the project root for claude-sbx.

GitHub: sbx proxies the credentials itself. A launch in a git repository stops with an `ERROR:` unless a
global "github" sbx secret exists (`sbx secret ls --service github --global`; set with `sbx secret set
github`); its presence also selects the github-scoped fragments. A secret scoped to one sandbox is not seen:
that would need the sandbox name. See `src/sbx/github-secret.ts`.

Symlinks: sbx only mounts the project, the nearest folder at or above the launch folder holding a `.git`
entry (`src/sbx/project-root.ts`; claude-sbx passes its own), so a symlink in it whose target lives outside it
(e.g. `.env` -> a real secrets file under `$HOME`) would dangle. The project is scanned for such links. A
relative target is first resolved against the directory holding the symlink: one that stays inside the project
needs nothing, one that leaves it is handled like an absolute target. That relies on sbx mounting the project
at its host path, which holds in clone mode too. A target that does not exist on the host, is a folder, is not
a regular file or does not lie inside the home folder stops the launch with an `ERROR:` before anything is
asked: only such files can be copied in. All not-yet-approved (project, source, target) triples are shown
together in one keyboard checklist (`src/sbx/symlink-approval-prompt.tsx`), all unchecked at first; unchecked
ones are declined for this launch only. Without a terminal `sbx-claude-code` declines them all with a
`WARNING:`, and claude-sbx stops. An approval lives under `sbxProjectSymlinkApprovals` in the local state file
(see "Local state" below), keyed by project, and is invalidated if the target changes. Each approved target is
copied to its identical path in the sandbox (one-way, redone every launch) and listed in CLAUDE.local.md. See
`src/sbx/symlink-scan.ts`, `src/sbx/symlink-approvals.ts`, `src/sbx/symlink-copies.ts`. Default excludes
(`node_modules`, `.git`, `dist`, `build`, `.next`, `target`, `vendor`) extend via `sbxSymlinkScanExcludeDirs`
in `~/.config/safe-agent-cli/settings.json`.

rtk (`src/sbx/rtk-sbx.ts`): a host whose `~/.claude/settings.json` runs the rtk hook gets rtk in the sandbox, when
its `rtk` is on PATH and at least 1.2.0 (otherwise a `WARNING:` and no rtk). The plugin `src/rtk-plugin` goes into
the sandbox's `~/.claude/safe-agent-cli/rtk-plugin/` with the host's binary as `bin/rtk` (copied when its sha256
differs; when it does not, the whole step is one `sbx exec`). Claude Code
puts the plugin's `bin/` on the Bash tool's PATH, where the rewritten `rtk …` commands find it; the plugin is
loaded through `CLAUDE_CODE_PLUGIN_DIRS`, after the launch-log mod. The hook itself, `"<plugin>/bin/rtk" hook
claude`, goes into the sandbox's `~/.claude/settings.json` (and out of it again when rtk stays
out), where `/hooks` lists it; the host's own hook command is not used (it may run a wrapper the sandbox lacks). A
binary that does not run there (`rtk --version` fails, e.g. another OS) is a `WARNING:` and neither plugin nor hook
is set up. rtk would still print "No hook installed" into rewritten commands' output, so such sessions get
`RTK_SUPPRESS_HOOK_WARNING=1`. `sbx-claude-code` installs the plugin in its setup stage and writes the hook at
commit (`withRtkHook`); the extension installs it in `sandboxSetup` and returns the hook in that point's settings.

rtk gain (`src/sbx/rtk-gain.ts`): a sandbox's rtk records into its own `history.db`, so both sbx launch paths add
those rows to the host's, where `rtk gain` shows them. This happens right after Claude exits (`afterSession`; in
`sbx-claude-code` after `sbx run` returns) and, for what that missed, during the setup of the next launch. One `sbx
exec` of Node in the sandbox prints the rows as JSON; the host inserts the ones it lacks in one transaction, only when
both databases have the same rtk schema version, after backing its own up once to
`$XDG_STATE_HOME/safe-agent-cli/sbx/rtk-history-backup.db`. A stopped sandbox is never started for it: `sbx exec` and
`sbx cp` both would, so the collection after a session checks `sbx inspect` first. It takes at most 10 seconds and
every failure is a `WARNING:`. The database is not mounted instead, because SQLite's WAL mode needs memory shared by
all its users, which a host and a microVM don't have. Accepted limits:

- `rtk gain --reset` on the host does not reach the sandboxes: the rows of those that still exist come back at the next
  collection. Sandboxes are recreated often, so nothing guards against it.
- A session whose collection was missed (the terminal was closed, the launcher killed) is lost when its sandbox is
  removed or recreated before the next launch.
- Only tables with one row per event are collected (`commands`, `parse_failures`, `hook_decisions`,
  `recall_events`). `engine_attribution` holds running totals, which would count twice, so `--by-rule`,
  `--by-pipeline`, `--by-method` and `--by-layer` show the host only. `rtk recall`'s own database stays out too.

Skills reach the sandbox through sbx's own machine-wide skill store (filled by `sbx skills import`, shared by
every sandbox), never through a copy by this tool. Each launch compares the store (path from `sbx skills ls
--json`) with `~/.agents/skills` and `~/.claude/skills` the way the import reads them (top-level symlinks
followed, symlinks inside a skill skipped, of a skill both have the `~/.agents/skills` copy) and logs a `WARNING:` naming missing or differing
skills with `sbx skills import --force` as the fix; store-only skills are not reported. See
`src/sbx/skill-store-drift.ts`.

## sbx launches through claude-sbx (`src/sbx/da-sbx-extension.ts`)

claude-sbx, the sandbox launcher of the infrastructure repo, owns the sandbox (name, image, clone mode, mounts)
and starts Claude with `sbx run -w <project root>`. It loads the module named by `"extension"` in
`~/.config/da-sbx/config.json` and calls its hooks; one that throws stops the launch. Point it at
`src/sbx/da-sbx-extension.ts`. Its types mirror claude-sbx's contract, which publishes none.

- `prepare` runs the host steps for the project root and returns `copyFiles`: approved symlink targets, the
  launch-log mod's files and, in clone mode, the files the clone lacks (below). claude-sbx copies each to its
  identical path in the sandbox on every start. It refuses a file inside a mounted folder (the project outside
  clone mode, the shared `~/.claude` folders, ...), so one a mount holds at its host path is left out and one
  mounted at another path stops the launch.
- `sandboxSetup` installs the rtk plugin when rtk goes in (see "sbx host steps") and returns
  `env.CLAUDE_CODE_PLUGIN_DIRS` (the mod's folder at its host path, then the rtk plugin's) and the rtk hook for the
  sandbox's settings.json. claude-sbx joins the folders after its own plugin folder, appends the hook to those
  already there, once, and removes what an earlier launch returned and this one does not. Only claude-sbx writes
  that file: it does so with `sbx cp`, which leaves it owned by the host's uid, so the sandbox user may not be able
  to write to it. `claude-sbx shell` calls only this point and ignores its settings.
- `beforeLaunch` writes claude-sbx's launch log, which holds the extension's lines too, to
  `~/.claude/safe-agent-cli/launch-log.json` in the sandbox, where the mod looks without
  `SAFE_AGENT_CLI_LAUNCH_LOG`. Lines go through claude-sbx's `log` (with their `OK:`/`SKIP:` label) and `warn`.
- `afterSession` adds the session's rtk statistics to the host's (see "rtk gain" above). claude-sbx calls it once `sbx
  run` has returned, for `run` and `clone`, but not when the launcher dies of a signal. A throw there would replace
  Claude's exit code.

claude-sbx redraws its live progress on a timer, so every host-step prompt runs inside its `ctx.prompt` (passed to
`runHostSteps` as `withTerminal`), which pauses the drawing and holds log lines back until the prompt has unmounted.
A new prompt in the host steps must go through `withTerminal` too. A claude-sbx without `ctx.prompt` draws over the
prompts; `CLAUDE_SBX_PLAIN_LOG=1` turns its live progress off.

Without a terminal (a worker the orchestrator starts) every question stops the launch with what to do: generated
`CLAUDE.local.md` files of other folders, an effort level that differs from the global one, and a
not-yet-approved symlink. Running `sbx-claude-code` once from a terminal in that folder answers them. claude-sbx shows
only an error's message, so the commands that fix it (see `ErrorWithFixCommands`) are appended to it.

Clone mode (`claude-sbx clone`, `src/sbx/clone-mode.ts`): sbx clones the repository onto the sandbox's own
volume, mounted at the project's host path, and mounts the host checkout read-only at `/run/sandbox/source`.
The clone holds the committed `HEAD` only, so the host steps also copy the project root's `CLAUDE.local.md` and
`.claude/settings.local.json` in (host wins: changes made to them in the sandbox are overwritten on the next
launch), and copy an approved symlink that git does not track to its own path (it is not in the clone; a
tracked one keeps its target copied, since copying its own path would turn it into a regular file there).
Uncommitted host changes and copied files git does not ignore are a `WARNING:`. The agent's commits come back
through the `sandbox-<name>` remote on the host. `sbx-claude-code` has no clone mode.

## sbx launches with the built-in lifecycle (`sbx-claude-code`)

`sbx-claude-code` runs the sbx host steps (above) for the launch folder, then creates, maintains and launches
the sandbox itself, in stages (`src/sbx/lifecycle/lifecycle.ts`): probe (sbx reads at once, image build),
provision (network policy, create or recreate-if-stale), wake (one exec, caches the sandbox's `$HOME`), setup
(steps at once), commit (the one write of the sandbox's `~/.claude/settings.json`), launch (`sbx run -w <launch
folder>`). Its lines carry `[stage/step]` after the level prefix (`src/sbx/lifecycle/stage-log.ts`). Linux only.
`sbx-claude-code shell` prepares the sandbox the same way and opens bash instead of Claude.

- Sandbox `claude-<project folder>-<6 hex of the root path>` (`src/sbx/lifecycle/project.ts`), created with
  `--skills readwrite` and the mounts of `src/sbx/lifecycle/mounts.ts`: the project, the read-only
  `~/.claude/{agents,commands,rules,hooks,output-styles,workflows}` (linked into the sandbox's `~/.claude`), and
  the parent folder of every symlink target directly inside those.
- Image, first match: `<project>/sbx/Dockerfile`, `sbxDockerfile`, the built-in
  [src/sbx/default.Dockerfile](src/sbx/default.Dockerfile) (the image of sbx's Claude Code
  kit, `docker.io/sbx/claude`, plus the official Node.js LTS, which runs status lines, hooks and the messaging
  spoke, and voice; always built, tagged `safe-agent-cli/default:latest` for others
  to start `FROM`). Builds are hash-gated (`src/sbx/lifecycle/template.ts`): the hash covers the Dockerfile and
  the ids of its external `FROM` images, which are pulled at most once per local calendar day, so an updated
  upstream image rebuilds the image and makes the sandbox stale.
- sbx creates every `claude` sandbox through its Claude Code kit, whatever the image, and the kit's setup
  writes hooks into the sandbox's settings.json that run `/usr/local/bin/sbx-claude-hook` from the kit's image.
  An image that does not start from that image (directly or through `safe-agent-cli/default`) lacks the
  script, and those hooks fail on every event.
- A sandbox whose image hash or mounts differ from its record, or that has none, is offered for
  recreation in a keyboard prompt (`src/sbx/lifecycle/recreate-prompt.tsx`; without a terminal it is kept with
  a `WARNING:`).
- Every launch adds `localhost` plus `sbxNetworkAllow` to sbx's machine-wide network policy, copies approved
  symlink targets (identical absolute path) and `sbxCopyFiles` (`~`-relative) in, copies the host's
  `enabledPlugins`, `extraKnownMarketplaces`, `model`, `effortLevel`, `statusLine`, `crossSessionInbound`,
  `outputStyle`, `autoMemoryEnabled` and `tui` into the sandbox's settings.json, installs the enabled plugins,
  copies `keybindings.json`, and runs `claude update` inside at most once per local calendar day (`--skip-update` skips it).
- `sbx cp` keeps the host's uid and mode. A copy the sandbox user writes to, or whose host file may be readable by
  its owner only, goes through `copyIntoSandbox` (`src/sbx/lifecycle/sbx-cli.ts`), which hands it to the sandbox user
  with `sudo chown` unless it is already theirs.
- Host listeners bind 127.0.0.1 on a block of three ports derived from the uid (`src/host-ports.ts`), so
  two accounts never collide: the cross-session messaging hub (`src/sbx/messaging/`, run by Bun as the hidden
  `__hub` subcommand, one per account, spokes run by the sandbox's `node`), PipeWire's PulseAudio TCP module
  for voice (loaded by the hub while it runs, no authentication; `src/sbx/voice.ts`), and the notification
  relay (see "Desktop notifications"). Messaging has no off switch. claude-generic may run beside it on the
  same account (its ports, socket folders and state differ): each hub skips only its own stand-ins in Claude's
  session registry, so it mirrors the other's into its sandboxes like host sessions, and a launch that finds
  claude-generic's hub (127.0.0.1:8766) only says so in an `INFO:` line.
- Records live one file per sandbox and per image under `$XDG_STATE_HOME/safe-agent-cli/sbx/` (default
  `~/.local/state`), next to the hub's and relay's logs (`src/sbx/lifecycle/records.ts`).

## Desktop notifications

`safe-claude-code` and `sbx-claude-code` show a desktop notification when a session needs attention
(`src/notify/`, Linux only). Claude Code's `http` hooks post every relevant hook event to a relay on the host:
from a session on the host at `127.0.0.1`, through the flag settings (`--settings`), whose hooks Claude Code
merges with those of every settings file; from a sandbox at `host.docker.internal`, written into its
settings.json. The relay (`src/notify/relay-main.ts`, one per account on the uid-derived port, detached,
replaced on every launch so it runs the current code and settings) shows a notification on Claude Code's own
`Notification` event (permission, idle and question prompts) and dismisses it on `UserPromptSubmit`,
`PreToolUse`, `PostToolUse` and `SessionEnd`, or after `notifyTimeoutSeconds` (default 30, 0 = until the
session moves on). `notifyImmediate` adds `PermissionRequest` and/or `Stop` to notify without Claude Code's
delay. It talks to `org.freedesktop.Notifications` through `gdbus`, which hands out ids to replace and close
a notification; what is on screen is kept in `notify-active.json`, so a successor relay can close what its
predecessor opened. Settings: `notifications` (default true), `notifyTimeoutSeconds`, `notifyImmediate`,
`notifyDebug` (the relay logs every payload). Anything that stops notifications (another OS, no `gdbus`, a
foreign program on the port) is a `WARNING:`, never a stop. State and log: `$XDG_STATE_HOME/safe-agent-cli/notify/`.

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

## Launch log

Claude Code's fullscreen renderer uses the alternate screen buffer, which hides everything printed before it
starts. The launcher therefore keeps printing its status lines to stderr as before (a failed launch must stay
readable in the terminal) and additionally hands them to a Claude Code mod, `src/launch-log-plugin/`:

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
  "sbx launches through claude-sbx").

Since only warnings are worth interrupting for, anything that should stop a launch is an `ERROR:` that exits.
`WARNING:` is reserved for what a launch can continue past: a global `~/.claude/CLAUDE.md`, a slow symlink
scan, and notices that are followed by an interactive prompt anyway.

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
into the session, so every entrypoint (`safe-claude-code`, `safe-codex`, both sbx entrypoints) runs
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
a wrapper already updates Claude. Neither sbx entrypoint runs it on the host: Claude runs inside the
container, where the host's `claude` is not the one being launched. `sbx-claude-code` runs `claude update`
inside the sandbox instead, by the same once-a-day rule, recorded per sandbox (`--skip-update` skips it).

## Local state

[src/local-state.ts](src/local-state.ts) owns `$XDG_CONFIG_HOME/safe-agent-cli/state.json` (default
`~/.config/safe-agent-cli/`): machine- and user-local state, never synced, unlike `settings.json` next
to it. Each feature owns one top-level key (`lastClaudeUpdate`, `sbxProjectSymlinkApprovals`,
`declinedEffortLevelUpdates`); a write
re-reads the file and replaces only its own key, keeping all others, unknown ones included. A
malformed file is moved to `state.json.bak` with a `WARNING:` and replaced — never a stop. The
obsolete `sbx-symlink-approvals.json` and the obsolete `sbxSymlinkApprovals` key (approvals per sandbox name)
are deleted when the approvals load, without carrying them over.

## Settings validation

Every Claude launch path (bwrap and sbx) runs `verifyClaudeSettingsOrExit`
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
Both sbx launch paths use the host's version too. When the version matches, the cached schema is used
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
