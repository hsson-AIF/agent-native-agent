#!/usr/bin/env bash
# ANA sandbox app supervisor (Hub P2): keeps this sandbox's app running on 0.0.0.0:$ANA_APP_PORT.
# The app is whatever <ANA folder>/.ana/app.sh starts (the agent writes it; see "A public app" in AGENTS.md).
#   - app.sh there → run it in its own process group (PORT=$ANA_APP_PORT, HOST=0.0.0.0), output to .ana/app.log
#   - it exits → start it again after 5 s, doubling up to 60 s while it keeps dying within a minute;
#     a run of a minute or more, or a stop on purpose (SIGTERM: "kill -- -$(cat .ana/app.pid)"), resets to 5 s
#   - no app.sh → look again every 5 s; remove it to turn the app off
# Started by ana-entrypoint when ANA_APP_PORT is set. A new pod (sleep → wake, OOM) starts the app again by itself.
set -uo pipefail

DIR=${1:?usage: app-supervisor.sh <ANA folder>}
PORT_APP=${ANA_APP_PORT:?ANA_APP_PORT is not set}
MIN=${ANA_APP_BACKOFF_MIN:-5}     # seconds (tests make these short)
MAX=${ANA_APP_BACKOFF_MAX:-60}
LONG=${ANA_APP_LONG_RUN:-60}      # a run this long counts as healthy
LOG_MAX=$((5 << 20))
SH="$DIR/.ana/app.sh" LOG="$DIR/.ana/app.log" PID="$DIR/.ana/app.pid"

child=0
stop() {
  if [ "$child" -gt 0 ]; then kill -TERM -- "-$child" 2>/dev/null || kill -TERM "$child" 2>/dev/null; fi
  rm -f "$PID"
  exit 0
}
trap stop TERM INT

delay=$MIN
while :; do
  if [ ! -f "$SH" ]; then delay=$MIN; sleep "$MIN" & wait $!; continue; fi
  mkdir -p "$DIR/.ana"
  if [ -f "$LOG" ] && [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt "$LOG_MAX" ]; then mv -f "$LOG" "$LOG.1"; fi
  echo "[app] $(date -u +%FT%TZ) starting .ana/app.sh on 0.0.0.0:$PORT_APP" >>"$LOG"
  start=$(date +%s)
  # Its own process group, so a restart or a stop takes the whole app (app.sh and what it started).
  (cd "$DIR" && exec env PORT="$PORT_APP" HOST=0.0.0.0 setsid -w bash .ana/app.sh) >>"$LOG" 2>&1 </dev/null &
  child=$!
  echo "$child" >"$PID"
  wait "$child"; code=$?
  child=0; rm -f "$PID"
  ran=$(( $(date +%s) - start ))
  crashed=1
  if [ "$ran" -ge "$LONG" ] || [ "$code" -eq 143 ]; then delay=$MIN; crashed=0; fi
  echo "[app] $(date -u +%FT%TZ) exited (code $code after ${ran}s); again in ${delay}s" >>"$LOG"
  sleep "$delay" & wait $!
  if [ "$crashed" -eq 1 ]; then   # crashing again and again waits longer: 5, 10, 20, 40, 60, 60 …
    delay=$(( delay * 2 )); [ "$delay" -gt "$MAX" ] && delay=$MAX
  fi
done
