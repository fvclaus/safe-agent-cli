---
isolation: proxy
---
### Sandbox: modified `bwrap`

Bash commands run through a `bwrap` shim, not stock Claude Code sandboxing. Source:
`readlink -f "$(command -v bwrap)"` (transforms in `bwrap-transform.ts` next to it).

Suspect the shim when the effective sandbox doesn't match the reported config (`/sandbox`,
the session's sandbox description), e.g.:

- a path the config allows is `Read-only file system`, or a denied path is writable
- only some subdirectories of the project are read-only
- network or proxy errors (`407`, connection refused on the proxy port)
- git fails inside a worktree

To debug, put `BWRAP_WRAPPER_DEBUG=1` in a single command (e.g.
`BWRAP_WRAPPER_DEBUG=1 touch <path>`), then read `/tmp/bwrap-wrapper.log`: `argv:` is what
Claude Code passed, `exec:` what the shim ran, the lines between are its changes. Effective
mounts: `grep <path> /proc/self/mountinfo`. Report findings; don't edit the shim to get around
a restriction.

#### Proxy errors (`407`, `CONNECT tunnel failed`)

Proxy failures can be transient, so capture them in the same turn, before retrying anything:

```bash
curl -sv -o /dev/null https://<failing-host>/ 2>&1 \
  | sed -E 's#(Proxy-Authorization:).*#\1 ***#I; s#://[^@/ ]*@#://***@#g'
```

The `sed` is required: `curl -v` prints the proxy credentials, both in the proxy URL and in the
`Proxy-Authorization` header. Read the `CONNECT` line, the proxy's status line, and its
`Proxy-Authenticate` header and body, which usually name the reason. Then probe one or two
other hosts the same way:

- every host gets `407`: the session's own proxy is rejecting its credentials (an allowlist
  denial shows up as a `<sandbox_violations>` block, not as a `407`)
- only one host fails: allowlist or upstream problem

Each session reaches its own proxy: inside the sandbox it is always `127.0.0.1:3128`, relayed
to the session's `/tmp/claude-http-<hash>.sock` (`_srt_sock=` in the shim log). From that
socket to the proxy is host-side: `ss -xlp | grep claude-http` shows the `socat` serving each
socket, and its `TCP:localhost:<port>` argument names the session process listening on that
port. The sandbox hides host processes, so have the user run those checks in a normal
terminal, with any secrets in process arguments (e.g. `claude --settings {...}`) masked
before the output comes back.
