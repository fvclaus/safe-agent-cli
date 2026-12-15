---
isolation: proxy
---
### Sandbox: modified `bwrap`

Bash commands run through a `bwrap` shim, not stock Claude Code sandboxing: Claude Code
runs the root-owned stub first on PATH (`command -v bwrap`), which execs the shim, and the
shim execs `$REAL_BWRAP`. Source: the path in the stub's `exec` line (transforms in
`bwrap-transform.ts` next to it).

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
  | sed -E 's#(Proxy-Authorization:).*#\1 ***#I; s#(Proxy auth using \S+ with user ).*#\1***#; s#://[^@/ ]*@#://***@#g'
```

The `sed` is required: `curl -v` prints the proxy credentials, in the proxy URL, the
`Proxy-Authorization` header and its `Proxy auth using Basic with user '…'` line. Read the
`CONNECT` line, the proxy's status line, and its
`Proxy-Authenticate` header and body, which usually name the reason. Then probe one or two
other hosts the same way:

- every host gets `407`: the session's own proxy is rejecting its credentials (an allowlist
  denial shows up as a `<sandbox_violations>` block, not as a `407`)
- only one host fails: allowlist or upstream problem

Each session reaches its own proxy: the shim points the proxy variables (`HTTPS_PROXY`,
`ALL_PROXY`, `GIT_CONFIG_PARAMETERS`, …) at the session's backend on the host loopback, port
`CLAUDE_CODE_HOST_HTTP_PROXY_PORT` in the shim log, and drops Claude Code's relays on the fixed
ports `3128` / `1080`. Those ports are shared by every session, because the shim strips
`--unshare-net`: a proxy variable still on `3128` or `1080` reaches another session's relay
and gets `407`. That means the shim does not recognise the form Claude Code wrote it in; compare
`argv:` with `exec:` in the shim log and report it rather than working around it.
