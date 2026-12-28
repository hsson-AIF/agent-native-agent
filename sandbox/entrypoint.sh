#!/usr/bin/env bash
# ANA sandbox entrypoint: seed the ANA folder, start the agent in tmux, keep the server running.
set -euo pipefail

NAME=${ANA_NAME:-sandbox-ana}
case "$NAME" in
  *-ana) ;;
  *) echo "[sandbox] ANA_NAME must end with -ana (got '$NAME')" >&2; exit 64 ;;
esac
DIR=/ana/$NAME

# 1. First start: fill the folder from the image's template. Later starts keep what the agent changed.
# The marker is written last, so an interrupted copy is redone. The seed is committed to git
# so there is always a point to go back to after the agent changes the app.
if [ ! -f "$DIR/.ana-seeded" ]; then
  echo "[sandbox] seeding $DIR from /opt/ana-template"
  mkdir -p "$DIR"
  cp -a /opt/ana-template/. "$DIR/"
  if [ ! -d "$DIR/.git" ]; then
    git -C "$DIR" init -q
    git -C "$DIR" add -A
    git -C "$DIR" -c user.name=ana -c user.email=ana@sandbox.local commit -qm "seed from ana-sandbox image"
  fi
  date -u +%FT%TZ > "$DIR/.ana-seeded"
fi
cd "$DIR"

# 1b. Shared runtime (channel-core.js, server.js, …) from the image, at every start — fixes to it reach this
# folder with a new image. Committed in the folder's git; .ana/runtime-pin keeps a folder's own (runtime-sync.sh).
ana-runtime-sync /opt/ana-template "$DIR" || echo "[sandbox] runtime sync failed — starting with the folder's copy" >&2

# 1c. The agent looks at the screens it changes: a rule in the user-level CLAUDE.md and two Claude Code hooks (a
# changed screen file without a picture since holds the turn once). From the image, so old folders get it too.
node /usr/local/lib/ana/ui-check.js install "$HOME" || echo "[sandbox] screen check not installed" >&2

# 2. Agent session <name>-claude. The agent is the pane's own command, not typed into a shell: under gVisor
# tmux cannot see a pane's foreground process and falls back to the pane's command, so a shell pane always
# reads as "bash" (ANA then refuses to send). remain-on-exit keeps the pane after the agent exits, so
# "Restart agent" (respawn-pane -k) starts it again — and nothing is ever typed into a bare shell.
# The chat reads the conversation from this pane, so two things keep the pane plain conversation:
#  - Claude Code opens a changed-files panel beside the conversation when the pane is 144+ columns wide;
#    its text would land in chat messages. Keep it closed at each start (/diff still opens it on demand).
#  - Keep as much scrollback as the chat looks back over (HISTORY_LINES in channel-core.js), not tmux's 2000.
#  - Use Claude Code's classic renderer. On a fresh install it picks the fullscreen one, which redraws inside
#    the 50 visible rows and leaves no scrollback; a long turn then pushes the chat's last message off the pane,
#    the chat loses its place and drops what came between. The variable reaches the agent through tmux's
#    environment, so "Restart agent" keeps it too.
node -e '
  const f = require("os").homedir() + "/.claude.json", fs = require("fs");
  let c = {}; try { c = JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { if (e.code !== "ENOENT") process.exit(0); }
  if (c.diffSidebarOpen === false) process.exit(0);
  c.diffSidebarOpen = false;
  fs.writeFileSync(f + ".tmp", JSON.stringify(c, null, 2), { mode: 0o600 }); fs.renameSync(f + ".tmp", f);
' || echo "[sandbox] could not turn off the diff panel" >&2
export CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1
export TMUX_SESSION=${TMUX_SESSION:-$NAME-claude}
if ! tmux has-session -t "=$TMUX_SESSION" 2>/dev/null; then
  tmux start-server \; set-option -g history-limit 10000 \
    \; new-session -d -s "$TMUX_SESSION" -c "$DIR" -x 200 -y 50 "${AGENT_CMD:-ana-agent}" \; set-option remain-on-exit on
  echo "[sandbox] started agent in tmux '$TMUX_SESSION'"
fi
# 2b. The chat sessions made with "+ New session" come back too (their Claude folders stay on the home disk).
ana-restore-sessions "$NAME" "$DIR" || echo "[sandbox] sessions not brought back" >&2
# 2c. Claude Code's one-time auto-compact question would hold the agent with nobody there — answered for the first minutes.
ana-answer-autocompact &

# 3. The app (Hub P2): with an app port, a supervisor keeps <ANA folder>/.ana/app.sh running on 0.0.0.0:$ANA_APP_PORT
# and starts it again when it dies — so a new pod (sleep → wake, OOM) brings the app back by itself.
app_sup=0
if [ -n "${ANA_APP_PORT:-}" ]; then
  ana-app-supervisor "$DIR" &
  app_sup=$!
  echo "[sandbox] app supervisor watching $DIR/.ana/app.sh (port $ANA_APP_PORT)"
fi

# 4. Server under a restart loop. ANA_SUPERVISED=1 makes "restart server" exit and come back here.
# With an app port, the public-app guard (H8) comes from the image, not the ANA folder: a folder made from an
# older image, or moved in, has a server.js without it. Only the server command gets it — no NODE_OPTIONS, so
# nothing else inherits it. If it is missing the server does not start (closed, not open).
server_cmd=(node server.js)
if [ -n "${ANA_APP_PORT:-}" ]; then
  GUARD=/usr/local/lib/ana/public-app-preload.js
  if [ ! -f "$GUARD" ]; then echo "[sandbox] $GUARD missing — not starting the server without the public-app guard" >&2; exit 70; fi
  server_cmd=(node --require "$GUARD" server.js)
fi
child=0
stop() {
  [ "$child" -gt 0 ] && kill "$child" 2>/dev/null || true
  [ "$app_sup" -gt 0 ] && kill "$app_sup" 2>/dev/null || true
  tmux kill-server 2>/dev/null || true
  exit 0
}
trap stop TERM INT
while :; do
  "${server_cmd[@]}" &
  child=$!
  wait "$child" || true
  echo "[sandbox] server exited; starting again in 1s"
  sleep 1
done
