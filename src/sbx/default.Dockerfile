# The minimal sandbox image of sbx-claude-code: the image of sbx's Claude Code
# kit plus the official Node.js LTS and what voice dictation needs. sbx creates
# a `claude` sandbox through that kit whatever the image, and the kit's setup
# expects its image's files (e.g. /usr/local/bin/sbx-claude-hook, which the
# hooks it writes into ~/.claude/settings.json run). A
# project's sbx/Dockerfile or the user's sbxDockerfile can build on it with
#   FROM safe-agent-cli/default:latest
# to keep both.
FROM node:24-slim AS node

FROM docker.io/sbx/claude:latest

USER root

# The kit's image has no Node, which status lines, hooks and the messaging
# spoke run with. The official build also runs `node script.ts` (it strips
# types).
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack

# libsox-fmt-pulse: Claude Code records through SoX's `rec`, and plain `sox`
# only brings the ALSA backend; the host's sound server is reached over
# PulseAudio's TCP protocol.
RUN apt-get update && apt-get install -y --no-install-recommends sox libsox-fmt-pulse \
    && rm -rf /var/lib/apt/lists/*

# Claude Code ends its `rec` command with `silence 1 0.1 3% 1 2.0 3%`, which
# holds back quiet speech until louder sound follows, so the transcription
# trails the speaker. A key ends the recording anyway, so this wrapper drops
# the filter and passes everything before it on.
RUN cat > /usr/local/bin/rec <<'EOF' && chmod 755 /usr/local/bin/rec
#!/usr/bin/env bash
args=()
for arg in "$@"; do
  [ "$arg" = silence ] && break
  args+=("$arg")
done
exec /usr/bin/rec "${args[@]}"
EOF

# PULSE_SERVER is passed per launch (`sbx run -e`), since its port depends on
# the host account. PULSE_LATENCY_MSEC: SoX opens its stream without buffer
# attributes, so PulseAudio would deliver the audio in chunks of up to ~2 s.
RUN echo 'export AUDIODRIVER=pulseaudio' >> /etc/sandbox-persistent.sh \
    && echo 'export PULSE_LATENCY_MSEC=30' >> /etc/sandbox-persistent.sh

USER agent
