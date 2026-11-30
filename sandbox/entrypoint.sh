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

# 2. Agent session <name>-claude. The pane keeps a shell, so the agent can be restarted from it.
export TMUX_SESSION=${TMUX_SESSION:-$NAME-claude}
if ! tmux has-session -t "=$TMUX_SESSION" 2>/dev/null; then
  tmux new-session -d -s "$TMUX_SESSION" -c "$DIR" -x 200 -y 50
  tmux send-keys -t "$TMUX_SESSION" "${AGENT_CMD:-ana-agent}" Enter
  echo "[sandbox] started agent in tmux '$TMUX_SESSION'"
fi

# 3. Server under a restart loop. ANA_SUPERVISED=1 makes "restart server" exit and come back here.
child=0
stop() {
  [ "$child" -gt 0 ] && kill "$child" 2>/dev/null || true
  tmux kill-server 2>/dev/null || true
  exit 0
}
trap stop TERM INT
while :; do
  node server.js &
  child=$!
  wait "$child" || true
  echo "[sandbox] server exited; starting again in 1s"
  sleep 1
done
