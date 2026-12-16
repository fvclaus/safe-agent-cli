---
rtk: true
---
### rtk output differs from the real tool's

The rtk PreToolUse hook rewrites bare commands and condenses their output (e.g.
`gh run list` shows `[ok]`/`FAIL`, which `gh` never prints). Inside a pipe or
compound command the same call may not be rewritten, while another part of it is
(`gh run list | grep ok` runs as `gh run list | rtk grep ok`), so the tool prints
its native format. Never derive a grep pattern or parser from bare output; use
machine-readable output (`gh … --json … --jq …`), which rtk leaves alone.
