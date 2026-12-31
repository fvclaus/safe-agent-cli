# safe-agent-cli

Wrapper CLIs for launching Claude Code or Codex with scoped GitHub and GCP credentials.

## Commands

- `safe-claude-code` — launch Claude Code with scoped credentials under the bwrap-based sandbox setup
- `safe-codex` — launch Codex with scoped credentials
- `sbx-claude-code` — prepare the project on the host, then create, maintain and launch the sbx sandbox itself (image, mounts, network policy, plugins and settings, cross-session messaging, voice, desktop notifications; Linux only). `sbx-claude-code shell` opens bash in it instead. `--name <name>` gives a project another sandbox, and with `--clone` that one works on a private clone of the repository, so your checkout stays untouched. A project can bring its own setup in `sbx/sbx.setup.ts`, which runs on the host with your rights and without asking, so launch only projects you trust (see `sbx-claude-code --help`). A launch shows live progress (`SAFE_AGENT_CLI_PLAIN_LOG=1` for plain lines) and writes its full log to `~/.local/state/safe-agent-cli/sbx/launches/<sandbox>.log`.

`src/sbx/da-sbx-extension.ts` is the same host preparation as an extension of claude-sbx, the sandbox launcher
of the infrastructure repo: set `"extension"` in `~/.config/da-sbx/config.json` to its absolute path.

## Setup

### Prerequisites

- [Bun](https://bun.sh) — used for all package management and script execution

The following are only required if you use the respective integration:

- **GitHub** (`--gh`): [gh](https://cli.github.com) (must be installed natively, **not** via snap) and a keychain tool for PAT storage:
  - **Linux**: `secret-tool` (part of GNOME Keyring / libsecret)
    ```bash
    sudo apt install libsecret-tools
    ```
  - **macOS**: `security` (built-in Keychain CLI, no installation required)
- **GCP** (`--gcp`): [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) (must be installed natively, **not** via snap)

### Add to PATH

Add the repo-local `bin/` directory to your `PATH` so `safe-claude-code` and `safe-codex` are available globally:

```bash
export PATH="/path/to/safe-agent-cli/bin:$PATH"
```

Add this line to your `~/.bashrc` or `~/.zshrc` to make it permanent.

### Storing your GitHub PAT

The `--gh` flag looks up your PAT by name from the system keychain. Store it once, then use `--gh` or `--gh=<name>` to inject it.

**macOS** (Keychain):
```bash
security add-generic-password -U -s github.pat -a safe-agent-cli -w
```
(`-U` updates the entry if it already exists, so the same command works when you rotate the token.)

**Linux** (GNOME Keyring / libsecret):
```bash
secret-tool store --label="Github PAT safe-agent-cli" github.pat safe-agent-cli
```

The PAT name defaults to the current directory name. Use `--gh=<name>` to specify a different one.

### Agent instructions

Don't maintain launch-specific agent instructions (how to use the injected
GitHub/GCP credentials, sandbox git rules) in a global `~/.claude/CLAUDE.md`.
Use `claudeFragmentsDir` instead (see "CLAUDE.local.md generation" below): the
credential-usage instructions ship as built-in fragments and are composed into
`CLAUDE.local.md` only on launches where they apply. The launcher warns when a
global `~/.claude/CLAUDE.md` exists, since its content stays outside the
generated file.

## Features

- Shared CLI for:
  - `--gh` / `--github[=PAT_NAME]`
  - `--gcp` / `--google-cloud`
  - `--project <PROJECT_ID>`
- GitHub PAT lookup from the system keychain (`security` on macOS, `secret-tool` on Linux)
- GCP service-account impersonation and temporary ADC/gcloud config generation
- `CLAUDE.local.md` generation from a personal fragments library plus built-in fragments (see below)
- `git-sandboxed`, a `GITHUB_TOKEN`-authenticated git wrapper put on `PATH` inside the sandbox when `--gh` is enabled
- A launch log shown inside Claude Code's fullscreen renderer, which would otherwise hide everything printed before it starts (see "Launch log" in `CLAUDE.md`)
- Claude-specific launch behavior through a Claude adapter
- Best-effort Codex launch behavior through a Codex adapter

## User settings

safe-agent-cli reads an optional settings file from
`$XDG_CONFIG_HOME/safe-agent-cli/settings.json` (default:
`~/.config/safe-agent-cli/settings.json`). Missing file means all defaults.

Parsing is strict: malformed JSON, a wrong type or an unrecognized key aborts
the launch — an opt-in setting disabled by a typo would
otherwise fail silently, which is the exact failure mode this tool exists to
prevent.

| Setting | Type | Default | Effect |
|---------|------|---------|--------|
| `checkRtk` | boolean | `false` | Before launching Claude, verify [rtk](https://github.com/rtk-ai/rtk) is initialized: the `rtk` binary is on PATH and `~/.claude/settings.json` contains the `rtk hook claude` PreToolUse hook (or a hook that runs an `rtk-hook-worktree-safe.sh` wrapper, under any path). Any failure aborts the launch with a hint to run `rtk init -g`. rtk must also be 1.2.0 or later: older versions rewrite git commands in Claude Code worktrees, where Claude Code refuses them ([rtk#3864](https://github.com/rtk-ai/rtk/issues/3864)); an older or unreadable version aborts the launch with the update command. Both sbx launch paths (`sbx-claude-code` and the claude-sbx extension) check only this version. |
| `claudeFragmentsDir` | string | unset | Its presence is the on/off switch — when set, every `safe-claude-code` launch regenerates `CLAUDE.local.md` in the current repo from the markdown fragments in this directory (see "CLAUDE.local.md generation" below). Unset means the feature is entirely skipped. |
| `defaultClaudeModel` | string | unset | Model for projects that name none: on every `safe-claude-code` or sbx launch, a project whose `.claude/settings.local.json` has no `model` gets this value written there (see "Per-project model and effort defaults" below). An alias (`opus`) or a full model id, passed on verbatim. Unset means no model is written. |
| `sbxDockerfile` | string | unset | Dockerfile `sbx-claude-code` builds the sandbox image from when the project has no `sbx/Dockerfile`; `~` is expanded. Unset means the built-in minimal image. Start it with `FROM safe-agent-cli/default:latest` to keep voice, Node.js and the files sbx's Claude Code kit expects (`docker.io/sbx/claude`, which the default image builds on). |
| `sbxNetworkAllow` | string[] | unset | Hosts `sbx-claude-code` adds to sbx's machine-wide network policy on every launch, next to `localhost` (exact hosts, `*.` wildcards, `host:port`). |
| `sbxCopyFiles` | string[] | unset | `~/...` files `sbx-claude-code` copies into the sandbox on every launch, to the same `~`-relative path (e.g. the script your `statusLine` runs). |
| `sbxMemory` | string | unset | Memory limit of the sandboxes `sbx-claude-code` creates: a whole number followed by `m` or `g`, at least `512m` (e.g. `"8g"`). Unset means sbx's default, half of the host's memory (at most 32 GiB). sbx fixes it at creation, so after a change the next launch offers to recreate the sandbox. |
| `sbxCpus` | number | unset | CPU limit of those sandboxes, handled the same way. Unset means sbx's default, all CPUs. |
| `sbxClipboard` | boolean | `true` | Every `sbx-claude-code` launch turns on sbx's `clipboard.imagePaste` and `clipboard.textCopy`, so Ctrl+V pastes images into Claude and copying in Claude reaches your clipboard. Both are machine-wide: every sandbox can then read images from your clipboard and write text to it. `false` leaves sbx's settings as they are; turn them off with `sbx settings set <key> false`. |
| `notifications` | boolean | `true` | Desktop notifications (Linux, needs `gdbus`) when a `safe-claude-code` or `sbx-claude-code` session asks for permission, a question, or is idle; dismissed once the session moves on. |
| `notifyTimeoutSeconds` | number | `30` | Seconds a notification stays on screen; `0` keeps it until the session moves on. |
| `notifyImmediate` | string[] | `[]` | `"permission"` and/or `"finished"`: notify at once when a permission prompt opens or Claude stops, instead of after Claude Code's own delay (about 6 s and 60 s). |
| `notifyDebug` | boolean | `false` | The notification relay logs every hook payload, message text included, to `~/.local/state/safe-agent-cli/notify/notify-relay.log`. |
| `sbxSymlinkScanExcludeDirs` | string[] | unset | Extra directory names both sbx launch paths skip when scanning the project for symlinks pointing outside it, in addition to `node_modules`, `.git`, `dist`, `build`, `.next`, `target` and `vendor`. |

Example:

```json
{
  "checkRtk": true,
  "claudeFragmentsDir": "~/shared-work/claude/fragments",
  "defaultClaudeModel": "opus"
}
```

## Per-project model and effort defaults

Claude Code saves a `/model` or `/effort` pick in the global
`~/.claude/settings.json`, so a choice made in one project becomes the starting
point of every other. `safe-claude-code` and the sbx launches therefore write
defaults into the project's `.claude/settings.local.json`, which takes
precedence over the global file:

- **Model:** `defaultClaudeModel` is written as `model`. Without
  `defaultClaudeModel` no model is written.
- **Effort:** every model listed under `modelSettings` in
  `~/.claude/settings.json` gets `effortLevel: "medium"`.

Each value is written once. A `model`, or a model's `effortLevel`, that is
already in `settings.local.json` is left alone, whether a previous launch or
you put it there — so edit that file to give a project its own model or effort,
and note that changing `defaultClaudeModel` later only reaches projects that
have no `model` yet. Only `settings.local.json` is consulted: a `model` in the
checked-in `.claude/settings.json` does not stop the default from being
written, and is overridden by it.

A pick made inside a session still applies to that session; the next launch
starts from the project's values again.

## CLAUDE.local.md generation

When `claudeFragmentsDir` is set, `safe-claude-code` regenerates `CLAUDE.local.md`
in the current repo's root before every launch, composed from the `*.md`
fragments in that directory. Each fragment may carry YAML frontmatter scoping
it to a specific context:

```markdown
---
org: developer-akademie-gmbh
isolation: [proxy, sbx]
---
Rules that only apply in Developer-Akademie-GmbH repos.
```

- `org` matches the repo's GitHub owner (case-insensitive), parsed from the
  `origin` remote. A repo with no remote at all doesn't fail — org-scoped
  fragments simply don't match. A remote on a host other than `github.com`
  aborts generation (and the launch).
- `isolation` matches `proxy` (`safe-claude-code`'s bwrap-based launches) or
  `sbx` (`sbx-claude-code` and claude-sbx launches).
- `org` and `isolation` accept a single string or a list (OR within a key).
- `github` (boolean) matches whether the launch has `--gh`/`--github` enabled.
- `githubMasked` (boolean) matches whether Claude Code's own sandbox masks
  `GITHUB_TOKEN` (`sandbox.credentials.envVars`) — only meaningful alongside
  `github: true`.
- `gcp` (boolean) matches whether the launch has `--gcp`/`--google-cloud`
  enabled.
- `rtk` (boolean) matches whether the rtk PreToolUse hook (`rtk hook claude`)
  is installed — in `~/.claude/settings.json` for `safe-claude-code`; for sbx
  launches, whether rtk goes into the sandbox (the host runs the rtk hook and
  its `rtk` is 1.2.0 or later).
- When a fragment sets more than one key, all of them must match (AND across
  keys). A key a fragment omits is a wildcard for that dimension; a fragment
  with no frontmatter at all always matches.

Matching fragments are concatenated in alphabetical filename order, each
preceded by a comment naming its source path, under a header noting the file
is auto-generated and pointing back at `claudeFragmentsDir` — so an agent
asked to change an instruction knows to edit the fragment, not the generated
file. safe-agent-cli's own built-in fragments in
[`src/fragments/`](src/fragments/) (e.g. how to use `git-sandboxed`, or the
GCP credential environment) go through the same matching and are appended
after the user's own fragments. Any problem (a missing fragments directory, malformed frontmatter, an
unsupported git remote) aborts the launch outright; this feature never
silently degrades.

## Launch checks

### `origin/HEAD` matches the remote's default branch

Agent-created worktrees branch off the local `refs/remotes/origin/HEAD`. If it
is unset or points at a different branch than the remote's default, worktrees
silently get the wrong base, so the launcher checks it on every launch and
aborts when it is wrong. Fix it with `git remote set-head origin --auto`.

### Dangling worktrees

When the repository is on GitHub and has other worktrees, every launch from a
terminal (sbx launches included) lists those that are probably done: the branch
was merged through a pull request, the branch was pushed once and no longer
exists on GitHub, or the worktree has no branch. You choose which to delete,
together with their local branches; nothing is checked at first, and what you
keep is listed again next time.

- Uncommitted changes and unmerged commits are shown in red. `a` (all) leaves
  such worktrees out; Space checks them one by one.
- Ignored files that go with a worktree (e.g. `.env`) are named.
- A worktree that is locked, contains another worktree or has a running session
  in it can't be chosen.
- Never-pushed branches, branches with an open pull request and the default
  branch are not listed.

The check asks GitHub through `gh` and stops the launch when `gh` is missing,
logged out or fails. sbx launches use the host's own `gh auth login`.

## The bwrap shim

Claude Code sandboxes every Bash command with `bwrap` (bubblewrap), building the
argument list itself. Some of those defaults are hardcoded in the harness and
cannot be changed through settings. This repo ships a shim at
[`src/bin/bwrap`](src/bin/bwrap) — run by Claude Code through a root-owned stub
(see [Setup](#setup-the-root-owned-bwrap-stub) below), with `REAL_BWRAP`
pointing at the genuine one — that rewrites the arguments on the way through to
fix four problems. The pure rewriting logic lives in
[`src/bin/bwrap-transform.ts`](src/bin/bwrap-transform.ts) and is covered by unit
tests.

1. **Sandboxed processes are unreachable from the host.** Claude Code passes
   `--unshare-net`, giving the sandbox its own network namespace, so a dev
   server, database, or preview the agent starts can't be reached from your
   machine. The shim strips `--unshare-net` so the sandbox shares your **host
   network namespace** and everything binds on the same `localhost` you use.

   Claude Code's in-sandbox proxy relays listen on fixed ports (`3128`, `1080`),
   which only works with a private namespace: in the shared one, concurrent
   sessions fight over those ports and one session's requests reach another
   session's proxy backend, failing with `407 Proxy Authentication Required`.
   The shim therefore drops the relays and points every proxy variable
   (`*_PROXY`, `CLOUDSDK_PROXY_PORT`, `GIT_SSH_COMMAND`, …) straight at the
   session's own host backend, whose ports Claude Code passes as
   `CLAUDE_CODE_HOST_HTTP_PROXY_PORT` / `CLAUDE_CODE_HOST_SOCKS_PROXY_PORT`.

2. **Command exit codes are lost under zsh.** Claude Code wraps each command with
   a proxy-cleanup trap, `trap "kill %1 %2 2>/dev/null; exit" EXIT`. Under zsh a
   bare `exit` in a trap returns the status of the trap's last command (the
   `kill`), so a passing command can report failure — or a failing one success —
   depending on whether the network-proxy relays are still alive. The shim
   rewrites the trap to capture `$?` first and re-exit with it, preserving the
   command's real exit code. This is a no-op under bash, which doesn't have the
   bug.

3. **git fails inside worktrees.** In a git worktree, `.git` is a *file*
   containing `gitdir: <path>` that points into the main repo's
   `.git/worktrees/<name>/`. Claude Code binds only the pointer file, not its
   target, so git commands fail in the sandbox. The shim detects the pointer,
   reads the target, and injects the missing read-write binds for both the main
   git dir (`refs`, `objects`, `packed-refs`) and the worktree metadata dir
   (`HEAD`, `MERGE_HEAD`, lock files).

4. **`.claude/` can't be made writable through settings.** Claude Code binds the
   project root read-write, then layers a hardcoded wall of `--ro-bind` mounts on
   top that mask `.claude/settings.json`, `.claude/{hooks,skills,commands,agents,workflows,routines,output-styles}`,
   `.claude/.cc-writes`, `.mcp.json`, `.git/config`, the dotfiles, and more —
   regardless of what `sandbox.filesystem.allowWrite` requests. The shim reads
   the merged Claude settings (`~/.claude/settings.json`, then the project's
   `.claude/settings.json` and `.claude/settings.local.json`) and, for any path
   **explicitly** listed in `allowWrite`, makes it writable in two ways. Because
   `bwrap` applies binds in order (last wins), it (a) drops any deny `--ro-bind`
   whose target falls *inside* the whitelisted path — letting the earlier
   read-write bind show through — and (b) re-binds the whitelisted path
   read-write *after* the deny wall, so it also wins when it is nested under a
   denied parent (e.g. `allowWrite: [".claude/hooks/.venv"]` while the harness
   denies the whole `.claude/hooks`: the harness binds `.venv` rw but too early,
   so its own parent deny shadows it — re-binding last fixes the ordering, and
   the rest of `.claude/hooks` stays read-only). A `denyWrite` entry re-protects a
   subtree.

   The bare project root (`.`) is ignored on purpose — it is already the default
   read-write mount, and honoring it would blanket-undeny `.git/config`,
   `.mcp.json`, and the dotfiles too. To make the project's `.claude/` writable,
   whitelist it explicitly:

   ```json
   // .claude/settings.local.json
   {
     "sandbox": {
       "filesystem": { "allowWrite": [".", ".claude"] }
     }
   }
   ```

   > ⚠️ **Security note:** Claude Code hooks run on the *host*, outside the
   > sandbox. Making `.claude/` writable lets an agent modify `.claude/hooks/` or
   > the `hooks` block in `.claude/settings.json`, which then execute on the host
   > on the next launch — a sandbox-escape vector. Whitelist only the paths you
   > actually need writable, and use `denyWrite` to re-protect sensitive subtrees.

### Setup: the root-owned `bwrap` stub

Claude Code runs the first `bwrap` on `PATH` that only root can change: the file
and every folder up to `/` must be owned by root and writable by nobody else. It
skips the shim in this repo, so `safe-claude-code` reaches it through a
root-owned stub, `/opt/safe-agent-cli/<checkout path>/bwrap`, a short script
that execs this checkout's `src/bin/bwrap`. The adapter puts the stub's folder
first on `PATH` for the sessions it launches only, so no other Claude Code
session, yours or another user's, runs it.

`safe-claude-code` checks the stub before every launch and stops when it is
missing, differs from what this checkout expects, or is not root-only, printing
the `sudo` commands that install it. Each checkout (e.g. a worktree you launch
from) has its own stub. It also stops while a managed settings document sets
`sandbox.bwrapPath`: Claude Code runs that one in place of any `bwrap` on `PATH`.
Its own drop-in, `/etc/claude-code/managed-settings.d/safe-agent-cli.json`, it
removes first with `sudo rm` (asking for your password if sudo needs it), as
long as the file holds `sandbox.bwrapPath` alone; without a terminal it prints
the command instead.

The stub only decides which file Claude Code starts; the shim it execs stays in
this repo, editable without `sudo`, and runs outside the sandbox. Sandboxed
commands can therefore change it in a session whose project is this repo (or
that lists it in `allowWrite`), as they could with the shim on `PATH`.

The adapter also sets `REAL_BWRAP`; a process that reaches the shim without it
gets the arguments passed through to the genuine `bwrap` unchanged. The genuine
`bwrap` is the first ELF binary named `bwrap` on `PATH`: the stub and the shim
are scripts, so neither is ever taken for it, and the shim refuses to exec a
`REAL_BWRAP` that is a script.

### Debugging the shim

Set `BWRAP_WRAPPER_DEBUG=1` before launching to append, per sandboxed command, the
`bwrap` args Claude Code passed in (`argv:`), each `.claude` deny the shim removes
(`undeny:`), each whitelisted path it re-binds (`rebind:`), the project root it
makes writable again (`restore root:`), and the rewritten invocation (`exec:`) to
`/tmp/bwrap-wrapper.log`. A single Bash command that sets `BWRAP_WRAPPER_DEBUG=1`
itself (e.g. `BWRAP_WRAPPER_DEBUG=1 ls`) turns logging on for just that command, no
relaunch needed. The built-in `bwrap-shim.md` fragment tells the agent the
same, so it can point you here when a mount looks wrong.

## Architecture

- `src/launcher/safe-agent-cli.tsx` — Shared CLI parsing, prompting, integration composition, cleanup, and final process launch.
- `src/integrations/github.ts` — GitHub flags and credential setup.
- `src/integrations/gcp.ts` — GCP flags and impersonation setup.
- `src/adapters/claude-code.ts` — Claude-specific settings handling, env injection, and launch args.
- `src/adapters/codex.ts` — Codex-specific config/env mapping and launch args.
- `src/commands/claude-code.tsx`, `src/commands/codex.tsx` — Thin public entrypoints.
- `src/commands/sbx-claude-code.ts`, `src/sbx/lifecycle/`, `src/sbx/messaging/`, `src/sbx/voice.ts`, `src/sbx/default.Dockerfile` — The built-in sbx lifecycle of `sbx-claude-code`.
- `src/reporting/` — What a launch does as events, and what shows them: plain lines, the live progress of `sbx-claude-code`, and its log file.
- `src/notify/` — Desktop notifications for `safe-claude-code` and `sbx-claude-code`: the hooks, and the relay that shows and dismisses them.
- `src/sbx/host-steps.ts`, `src/sbx/` — Host-side preparation of an sbx launch (settings validation, `sandbox.enabled: false`, project defaults, symlink approvals turned into files to copy, fragments).
- `src/sbx/rtk-sbx.ts`, `src/sbx/rtk-gain.ts` — rtk inside the sandbox, and its statistics added to the host's `rtk gain` when Claude exits and at the next launch. After `rtk gain --reset` on the host, the commands of sandboxes that still exist come back; `--by-rule`, `--by-pipeline`, `--by-method` and `--by-layer` count the host's commands only.
- `src/sbx/lavish-port.ts` — Publishes one port per sandbox on `127.0.0.1` (random, 61000-61999, kept for that sandbox) for [Lavish](https://github.com/kunchenguid/lavish-axi), so the links it prints in a sandbox open in the host's browser. If that fails, the launch stops.
- `src/sbx/da-sbx-extension.ts` — That preparation as an extension of the infrastructure repo's claude-sbx launcher.
- `src/claude-fragments.ts`, `src/fragments/` — CLAUDE.local.md generation and the built-in fragments.
- `src/worktrees/` — The list of dangling worktrees: what git and GitHub know about them, the prompt, and the deletion.
- `src/user-settings.ts` — Strict parsing of `~/.config/safe-agent-cli/settings.json`.
- `src/bin/git-sandboxed` — `GITHUB_TOKEN`-authenticated git wrapper for use inside the sandbox (symlinked at `bin/git-sandboxed` for local testing outside it).

## Development

Use Bun for all package management and scripts.

```bash
bun install
bun run typecheck
bun test
bun src/commands/claude-code.tsx --help
bun src/commands/codex.tsx --help
```

The bwrap shim's argument-rewriting logic is unit-tested in
[`test/bwrap-transform.test.ts`](test/bwrap-transform.test.ts); run it with
`bun test`.

There is also a sandbox test harness:

```bash
bun scripts/test-sandbox.ts bash
bun scripts/test-sandbox.ts --gh "gh auth status"
bun scripts/test-sandbox.ts --gcp --project my-project "gcloud projects list"
```

## CI

On every push and pull request, GitHub Actions runs:

- TypeScript checking via [`.github/workflows/tsc.yml`](.github/workflows/tsc.yml)
- The unit test suite via [`.github/workflows/test.yml`](.github/workflows/test.yml)
