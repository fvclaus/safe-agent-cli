---
paths:
  - "src/notify/**"
  - "src/host-ports.ts"
  - "test/notify*.test.ts"
---

# Desktop notifications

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
