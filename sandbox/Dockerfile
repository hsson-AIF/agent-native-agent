# ANA sandbox — one container = ANA server + tmux + coding agent + the ANA folder.
# Build from the repository root:   docker build -f sandbox/Dockerfile -t ana-sandbox:dev .
# Prepare a machine:               sudo bash machine/install.sh   (builds this image as ana-sandbox:current)
# Run one sandbox:                  sandbox/run.sh <name>-ana <host-port> [runsc|kata|runc]
# Design: docs/design/sandboxed-agent-runners.ko.md
FROM node:24.21.0-bookworm-slim

# Pinned: raise it after checking chat, sessions and the permission prompts with the new version (the server reads its
# screen). The Codespaces setup (.devcontainer/setup.sh) pins its own.
ARG CLAUDE_VERSION=2.1.358

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tmux git ca-certificates curl procps tini ripgrep python3 less openssh-client iptables \
 && rm -rf /var/lib/apt/lists/*

# So the agent can see its own screens (ana-screenshot): headless Chromium, Korean and emoji fonts, puppeteer-core.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-noto-cjk fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --no-audit --no-fund puppeteer-core@22.15.0 && npm cache clean --force

RUN npm install -g --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_VERSION}" \
 && npm cache clean --force \
 && su node -s /bin/sh -c 'claude --version' | grep -q "^${CLAUDE_VERSION} "

# The template a new sandbox's ANA folder is seeded from (copied into the /ana volume on first start).
# Dependencies are installed here, so a sandbox needs no npm access at run time.
COPY --chown=node:node . /opt/ana-template
RUN cd /opt/ana-template && su node -s /bin/sh -c 'npm ci --no-audit --no-fund && npm cache clean --force'

COPY sandbox/netguard.sh /usr/local/bin/ana-netguard
COPY sandbox/entrypoint.sh /usr/local/bin/ana-entrypoint
COPY sandbox/agent.sh /usr/local/bin/ana-agent
COPY sandbox/restore-sessions.sh /usr/local/bin/ana-restore-sessions
COPY sandbox/answer-autocompact.sh /usr/local/bin/ana-answer-autocompact
COPY sandbox/app-supervisor.sh /usr/local/bin/ana-app-supervisor
COPY sandbox/runtime-sync.sh /usr/local/bin/ana-runtime-sync
# The source commit this image is built from (docker build --build-arg ANA_REV=…); the runtime sync and the Hub show it.
# Declared here, after the heavy layers: an ARG changes the cache key of every RUN below it, so declared at the top it
# rebuilt Chromium and the template's npm install for every commit (~360 MB of new layers each time).
ARG ANA_REV=unknown
RUN echo "$ANA_REV" > /etc/ana-image-rev
# The public-app guard the entrypoint preloads into the ANA server (independent of the ANA folder's copy).
COPY public-app-guard.js sandbox/public-app-preload.js sandbox/screenshot.js sandbox/ui-check.js /usr/local/lib/ana/
COPY sandbox/screenshot.sh /usr/local/bin/ana-screenshot
RUN chmod 755 /usr/local/bin/ana-netguard /usr/local/bin/ana-entrypoint /usr/local/bin/ana-agent /usr/local/bin/ana-restore-sessions /usr/local/bin/ana-answer-autocompact /usr/local/bin/ana-app-supervisor /usr/local/bin/ana-runtime-sync /usr/local/bin/ana-screenshot \
 && mkdir -p /ana && chown node:node /ana

# Starts as root only to set the network guard inside the container's own network namespace,
# then drops to uid 1000 with an empty capability bounding set (see netguard.sh).
ENV HOME=/home/node \
    LANG=C.UTF-8 LC_CTYPE=C.UTF-8 \
    DISABLE_AUTOUPDATER=1 \
    PORT=8809 BIND=0.0.0.0 \
    ANA_NAME=sandbox-ana \
    ANA_SUPERVISED=1 \
    AGENT_CMD=ana-agent
# Volumes are mounted by run.sh (/ana = ANA folder, /home/node = agent login); no VOLUME here,
# so a run without -v does not leave anonymous volumes behind.
EXPOSE 8809
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD curl -fsS http://127.0.0.1:8809/api/health >/dev/null || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/ana-netguard"]
