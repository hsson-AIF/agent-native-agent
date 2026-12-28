#!/usr/bin/env bash
# Claude Code 2.1.3xx asks once per account, at start, whether to compact near 400k tokens. Until it is answered the
# agent takes no message, so a sandbox that wakes for a scheduled job would stop there with nobody watching.
# ui-check.js install sets autoCompactWindow (400000) already; should the question still open, choose the same here:
# Enter on "Apply (all models)", and only on exactly that screen. Looks at every pane for the first minutes after the
# start; a question opened later meets a person, who answers it.
# usage: answer-autocompact.sh [seconds=180] [every=3]
set -uo pipefail
END=$((SECONDS + ${1:-180})); EVERY=${2:-3}
asked() {   # stdin: a pane's screen
  local -a L; mapfile -t L < <(grep -v '^[[:space:]]*$' | tail -n 8)
  [ "${#L[@]}" -gt 3 ] || return 1
  [[ "${L[-1]}" =~ ^[[:space:]]*enter\ to\ confirm\ ·\ esc\ to\ close[[:space:]]*$ ]] || return 1
  local l title=0 cur=0
  for l in "${L[@]}"; do
    [[ "$l" =~ ^[[:space:]]*Autocompact\ now\ defaults\ to\ [0-9]+k\ tokens[[:space:]]*$ ]] && title=1
    [[ "$l" =~ ^[[:space:]]*❯\ Apply\ \(all\ models\)[[:space:]]*$ ]] && cur=1
  done
  [ $title = 1 ] && [ $cur = 1 ]
}
while [ $SECONDS -lt $END ]; do
  for p in $(tmux list-panes -a -F '#{pane_id}' 2>/dev/null); do
    if tmux capture-pane -p -t "$p" 2>/dev/null | asked; then
      tmux send-keys -t "$p" Enter && echo "[sandbox] auto-compact question answered: near 400k tokens (pane $p)"
    fi
  done
  sleep "$EVERY"
done
exit 0
