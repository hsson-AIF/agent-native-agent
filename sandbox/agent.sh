#!/usr/bin/env bash
# Start the coding agent. Resume when this folder already has a conversation
# (same rule as .devcontainer/agent.sh); otherwise Claude's normal first-run login.
set -euo pipefail
export DISABLE_AUTOUPDATER=1
key=$(node -p 'process.cwd().replace(/[^A-Za-z0-9]/g, "-")')
shopt -s nullglob
history=("$HOME/.claude/projects/$key/"*.jsonl)
if [ "${#history[@]}" -gt 0 ]; then exec claude --continue; fi
exec claude
