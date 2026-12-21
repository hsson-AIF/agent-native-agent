#!/usr/bin/env bash
# Bring back the chat sessions made with "+ New session" after a restart (image update, sleep → wake, OOM).
# Their tmux sessions live only in the pod, but each keeps its own Claude folder on the home disk:
# ~/.claude-<ANA name>-<session> with an .ana-account mark (dashboard-api.js). For each such folder without a
# session, start one again with that folder (CLAUDE_CONFIG_DIR) — ana-agent resumes its last conversation there.
# A folder with .ana-session-off is left alone. Codex sessions are not brought back here.
# usage: restore-sessions.sh <ANA name> <ANA folder>
set -uo pipefail
NAME=${1:?ANA name}; DIR=${2:?ANA folder}
shopt -s nullglob
for d in "$HOME"/.claude-"$NAME"-*/; do
  d=${d%/}; s=${d##*/.claude-}
  [ -f "$d/.ana-account" ] || continue
  [ -f "$d/.ana-session-off" ] && continue
  [[ "$s" =~ ^[a-z0-9][a-z0-9-]*$ ]] || continue
  [ "$s" = "${TMUX_SESSION:-$NAME-claude}" ] && continue
  tmux has-session -t "=$s" 2>/dev/null && continue
  if tmux new-session -d -s "$s" -c "$DIR" -x 200 -y 50 -e "CLAUDE_CONFIG_DIR=$d" "${AGENT_CMD:-ana-agent}" \; set-option remain-on-exit on; then
    echo "[sandbox] brought back session '$s'"
  else
    echo "[sandbox] could not bring back session '$s'" >&2
  fi
done
exit 0
