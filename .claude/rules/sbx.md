---
paths:
  - "bin/sbx-claude-code"
  - "src/commands/sbx-claude-code.ts"
  - "src/sbx/**"
  - "src/rtk-plugin/**"
  - "src/rtk.ts"
  - "src/host-ports.ts"
  - "test/*sbx*.ts"
  - "test/rtk*.test.ts"
  - "test/symlink-*.test.ts"
  - "test/{clone-mode,copy-into-sandbox,host-steps-prompts,lavish-port,project-root,skill-store-drift}.test.ts"
---

# sbx launches

## sbx host steps

Separate from `safe-claude-code`'s bwrap-based (`proxy`) isolation. Both sbx launch paths, `sbx-claude-code` and
claude-sbx with the extension (below), prepare the project on the host first (`src/sbx/host-steps.ts`), with
no sandbox, sandbox name or image, in this order: the check for `CLAUDE.local.md` files generated for other
folders, settings validation, the GitHub check, the dangling worktrees (see "Dangling worktrees" in CLAUDE.md),
`sandbox.enabled: false` (see `src/claude-sandbox-setting.ts`),
`effortLevel` and `model` seeding (see "Project defaults" in CLAUDE.md), with `checkRtk` the rtk minimum version check
(`verifyRtkVersion` in `src/rtk.ts`), whether rtk goes into the sandbox (below), the symlink scan,
`CLAUDE.local.md` generation (isolation `sbx`; `gcp` is false, since sbx sandboxes have none; `rtk` is whether rtk
goes in), and the skill store check. A
launch that must stop throws. They write into the folder Claude starts in: the launch folder for
`sbx-claude-code`, the project root for claude-sbx.

GitHub: sbx proxies the credentials itself. A launch in a git repository stops with an `ERROR:` unless a
global "github" sbx secret exists (`sbx secret ls --service github --global`; set with `sbx secret set
github`); its presence also selects the github-scoped fragments. A secret scoped to one sandbox is not seen:
that would need the sandbox name. See `src/sbx/github-secret.ts`.

GitHub token: `verifyGithubToken` (same file) asks `https://api.github.com/rate_limit` from inside the running sandbox, in
the wake stage of `sbx-claude-code` and first in the extension's `sandboxSetup`. A 401 means that GitHub rejects the
token sbx's proxy adds, and with it every request, even for public repositories: an `ERROR:` with the `sbx secret set
github` command (`--sandbox <name>` when that sandbox has a secret of its own). Any other failure to ask is a `WARNING:`.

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
(see "Local state" in CLAUDE.md), keyed by project, and is invalidated if the target changes. Each approved target is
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

Lavish (`src/sbx/lavish-port.ts`): `lavish-axi` serves an agent's HTML pages from inside the sandbox, so both sbx launch
paths publish one port per sandbox on the host's 127.0.0.1, with the same number on both sides. It is random within
61000-61999 (above Linux's ephemeral ports and the blocks of `src/host-ports.ts`), recorded per sandbox name in
`$XDG_STATE_HOME/safe-agent-cli/sbx/lavish/`, and kept: a recreated sandbox gets it back. One sbx lists as `inactive` in
the running sandbox was taken by another program and is replaced. Claude gets `LAVISH_AXI_PORT`, `LAVISH_AXI_HOST` (the
sandbox's own IP, read on every launch: Lavish listens on loopback only by default, where a published port does not
arrive), `LAVISH_AXI_PUBLIC_URL` (links would name that IP otherwise), `LAVISH_AXI_NO_OPEN`, and the sandbox's
`NO_PROXY`/`no_proxy` plus that IP (Lavish's CLI talks to its server there, which the sandbox's HTTP proxy refuses); the
`shell` commands don't set them. A failure stops the launch. There is no authentication: every account on the host can reach the port.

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
- `sandboxSetup` checks the GitHub token (see "sbx host steps"), publishes the Lavish port, installs the rtk plugin when rtk goes in (see "sbx host steps") and returns
  the Lavish variables, `env.CLAUDE_CODE_PLUGIN_DIRS` (the mod's folder at its host path, then the rtk plugin's) and
  the rtk hook for the sandbox's settings.json. claude-sbx joins the folders after its own plugin folder, appends the hook to those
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

Clone mode (`claude-sbx clone` and `sbx-claude-code --clone`, `src/sbx/clone-mode.ts`): sbx clones the repository onto the sandbox's own
volume, mounted at the project's host path, and mounts the host checkout read-only at `/run/sandbox/source`.
The clone holds the committed `HEAD` only, so the host steps also copy the project root's `CLAUDE.local.md` and
`.claude/settings.local.json` in (host wins: changes made to them in the sandbox are overwritten on the next
launch), and copy an approved symlink that git does not track to its own path (it is not in the clone; a
tracked one keeps its target copied, since copying its own path would turn it into a regular file there).
Uncommitted host changes and copied files git does not ignore are a `WARNING:`. The agent's commits come back
through the `sandbox-<name>` remote on the host.

## sbx launches with the built-in lifecycle (`sbx-claude-code`)

`sbx-claude-code` runs the sbx host steps (above) for the launch folder, then creates, maintains and launches
the sandbox itself, in stages (`src/sbx/lifecycle/lifecycle.ts`): host checks (the daemon and the host steps, each a
step), probe (sbx reads at once, image build),
provision (network policy, create or recreate-if-stale), wake (one exec, caches the sandbox's `$HOME`), setup
(steps at once), commit (the one write of the sandbox's `~/.claude/settings.json`), launch (`sbx run -w <launch
folder>`), exit (once Claude has exited, adds the sandbox's rtk statistics to the host's). They are one
list, passed to `runStages`, which also announces them to the live progress (see "Reporting" in CLAUDE.md); log lines
carry `[stage/step]` after the level prefix. Linux only.
`sbx-claude-code shell` prepares the sandbox the same way and opens bash instead of Claude.

- The sbx daemon (`src/sbx/lifecycle/daemon.ts`) is started before the host steps, whose GitHub check would
  otherwise start it with this launch's environment: it outlives the launch, and a proxy variable naming a proxy that
  ends with the session (safe-chain's, for one) would cut every sandbox off. `HTTP_PROXY`, `HTTPS_PROXY` and
  `ALL_PROXY` are left out. A running daemon is left alone; `sbx daemon restart` frees one with a dead proxy.
- Sandbox `claude-<project folder>-<6 hex of the root path>`, with `--name X` followed by `--X`
  (`src/sbx/lifecycle/project.ts`), created with
  `--skills readwrite` and the mounts of `src/sbx/lifecycle/mounts.ts`: the project, the read-only
  `~/.claude/{agents,commands,rules,hooks,output-styles,workflows}` (linked into the sandbox's `~/.claude`), and
  the parent folder of every symlink target directly inside those.
- Image, first match: `<project>/sbx/Dockerfile`, `sbxDockerfile`, the built-in
  [src/sbx/default.Dockerfile](../../src/sbx/default.Dockerfile) (the image of sbx's Claude Code
  kit, `docker.io/sbx/claude`, plus the official Node.js LTS, which runs status lines, hooks and the messaging
  spoke, and voice; always built, tagged `safe-agent-cli/default:latest` for others
  to start `FROM`). Builds are hash-gated (`src/sbx/lifecycle/template.ts`): the hash covers the Dockerfile and
  the ids of its external `FROM` images, which are pulled at most once per local calendar day, so an updated
  upstream image rebuilds the image and makes the sandbox stale.
- sbx creates every `claude` sandbox through its Claude Code kit, whatever the image, and the kit's setup
  writes hooks into the sandbox's settings.json that run `/usr/local/bin/sbx-claude-hook` from the kit's image.
  An image that does not start from that image (directly or through `safe-agent-cli/default`) lacks the
  script, and those hooks fail on every event.
- Kits (`src/sbx/lifecycle/kits.ts`): every sandbox is created with Docker's `sbx/git-identity`, which copies the
  host's global git `user.name` and `user.email` into it once, at creation; without it commits are authored by
  `agent`. The launch stops with an `ERROR:` before creating or removing a sandbox when the host has not set both.
- `--clone` needs `--name` and a git repository. `sbx inspect` tells a clone apart (`source_repo_dir`), so a later launch
  with the same `--name` uses it without the flag. A sandbox created without it has to be recreated; declining that, or having no
  terminal to ask on, stops the launch, so that Claude never works on the checkout when a clone was asked for. The
  recreate prompt warns when the sandbox holds a clone, since unfetched commits go with it.
- Limits (`src/sbx/lifecycle/limits.ts`): `sbxMemory` and `sbxCpus` become `sbx create --memory`/`--cpus`; unset means
  sbx's defaults. More than the host has is an `ERROR:` before anything starts.
- A sandbox whose image hash, mounts or limits differ from its record, that has no record, or that lacks a kit (any
  version counts, per `sbx inspect --json`) is offered for recreation in a keyboard prompt
  (`src/sbx/lifecycle/recreate-prompt.tsx`; without a terminal it is kept with a `WARNING:`).
- Every launch adds `localhost`, `sbxNetworkAllow` and the project's `networkAllow()` to sbx's machine-wide network policy, copies approved
  symlink targets (identical absolute path) and `sbxCopyFiles` (`~`-relative) in, copies the host's
  `enabledPlugins`, `extraKnownMarketplaces`, `model`, `effortLevel`, `statusLine`, `crossSessionInbound`,
  `outputStyle`, `autoMemoryEnabled` and `tui` into the sandbox's settings.json, installs the enabled plugins,
  copies `keybindings.json`, and runs `claude update` inside at most once per local calendar day (`--skip-update` skips it).
- Plugins (`src/sbx/lifecycle/plugins.ts`): only what the sandbox's own plugin cache lacks is installed. A marketplace or
  plugin that can't be installed stops the launch with what the installer said, after all were tried; the way out is
  disabling the plugin in the host's `enabledPlugins`. A plugin whose marketplace is undeclared or a host path can never
  reach the sandbox and is a `WARNING:`.
- Every launch sets `feedbackSurveyRate` to 0 in the sandbox's settings.json, which turns off Claude Code's session
  survey there.
- Project setup (`src/sbx/lifecycle/project-setup.ts`): `<project>/sbx/sbx.setup.ts` is imported before anything starts;
  its `networkAllow()` hosts join `sbxNetworkAllow`, its `sandboxSetup(ctx, runDefault)` is a step of the setup stage. The
  contract is claude-sbx's, so one file serves both launchers, but `ctx.ensurePlaywrightMcp` is missing and `runDefault`
  does nothing. It runs on the host without approval, by design. A setup that returns no Promise or holds the event loop
  for a second stops the launch, so the launcher's own setup steps must not block that long either.
- Clipboard (`src/sbx/lifecycle/clipboard.ts`): every launch turns on sbx's machine-wide `clipboard.imagePaste` and
  `clipboard.textCopy`; `"sbxClipboard": false` leaves both as they are. A failure is a `WARNING:`.
- `sbx cp` keeps the host's uid and mode. A copy the sandbox user writes to, or whose host file may be readable by
  its owner only, goes through `copyIntoSandbox` (`src/sbx/lifecycle/sbx-cli.ts`), which hands it to the sandbox user
  with `sudo chown` unless it is already theirs.
- Host listeners bind 127.0.0.1 on a block of three ports derived from the uid (`src/host-ports.ts`), so
  two accounts never collide: the cross-session messaging hub (`src/sbx/messaging/`, run by Bun as the hidden
  `__hub` subcommand, one per account; each sandbox's spoke, run by its `node`, connects to it and keeps the
  connection open, so no port is published per sandbox), PipeWire's PulseAudio TCP module
  for voice (loaded by the hub while it runs, no authentication; `src/sbx/voice.ts`), and the notification
  relay (see `.claude/rules/notifications.md`). Messaging has no off switch and no
  authentication: a sandbox could attach under another's name and receive its messages. claude-generic may run
  beside it on the same account (its ports, socket folders and state differ): each hub skips only its own stand-ins in Claude's
  session registry, so it mirrors the other's into its sandboxes like host sessions, and a launch that finds
  claude-generic's hub (127.0.0.1:8766) only says so in an `INFO:` line.
- Microphone (`src/sbx/microphone-consent.ts`): while the voice module is loaded, every local process and sandbox can
  use the microphone, so the hub loads it only after a yes. The question comes once per machine, at the end of the wake
  stage, when the sandbox's image supports voice; either answer is kept as `microphoneSharing` in the local state file.
  Without a terminal and a saved yes, voice stays off. The hub's version names its microphone setting, so a launch with
  the other setting replaces the hub; the spokes reconnect by themselves.
- Records live one file per sandbox and per image under `$XDG_STATE_HOME/safe-agent-cli/sbx/` (default
  `~/.local/state`), next to the hub's and relay's logs and `launches/<sandbox>.log`, the full log of the sandbox's last
  launch (`src/sbx/lifecycle/records.ts`).
