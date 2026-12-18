#!/usr/bin/env bash
# ANA sandbox runtime sync: bring the ANA folder's shared runtime up to the image's, at every start.
# The folder is copied from the image once (first start) and is the agent's from then on — so fixes to the shared
# runtime never reached existing sandboxes. These files are the shared runtime: agents do not change them
# (AGENTS.md: "Don't patch channel-core.js"), so the image's copy simply replaces the folder's. Each replacement is
# committed in the folder's git ("runtime: sync from image …"), so it can be seen and undone.
# Not touched: dashboard.html, dashboard-api.js, work-ontology.js and the rest — each sandbox builds its own app there.
# A folder that must keep its own runtime puts a file .ana/runtime-pin (the reason inside) and is left alone.
set -uo pipefail

TEMPLATE=${1:?usage: runtime-sync.sh <template dir> <ANA folder>}
DIR=${2:?usage: runtime-sync.sh <template dir> <ANA folder>}
REV=$(cat /etc/ana-image-rev 2>/dev/null || echo unknown)
FILES="channel-core.js server.js agent-log.js graph-index.js permission-mode.js codex-settings.js public-app-guard.js collab-box.js"

[ -d "$DIR" ] || exit 0
if [ -f "$DIR/.ana/runtime-pin" ]; then echo "[sandbox] runtime pinned (.ana/runtime-pin) — not synced"; exit 0; fi

changed=()
for f in $FILES; do
  src="$TEMPLATE/$f"
  [ -f "$src" ] || continue
  if ! cmp -s "$src" "$DIR/$f"; then
    cp -p "$src" "$DIR/$f.ana-sync.tmp" && mv -f "$DIR/$f.ana-sync.tmp" "$DIR/$f" && changed+=("$f")
  fi
done

mkdir -p "$DIR/.ana"
list='[]'; if [ "${#changed[@]}" -gt 0 ]; then list=$(printf '"%s",' "${changed[@]}"); list="[${list%,}]"; fi
printf '{"image":"%s","syncedAt":"%s","changed":%s}\n' "$REV" "$(date -u +%FT%TZ)" "$list" > "$DIR/.ana/runtime.json"

if [ "${#changed[@]}" -gt 0 ]; then
  echo "[sandbox] runtime synced from the image ($REV): ${changed[*]}"
  if [ -d "$DIR/.git" ]; then
    # Only these files go into the commit — whatever else is staged or changed in the folder stays as it is.
    git -C "$DIR" add -- "${changed[@]}" 2>/dev/null
    git -C "$DIR" -c user.name=ana -c user.email=ana@sandbox.local commit -q -m "runtime: sync from image ($REV) — ${changed[*]}" -- "${changed[@]}" 2>/dev/null \
      || echo "[sandbox] runtime sync: could not commit (the files are updated)" >&2
  fi
fi
exit 0
