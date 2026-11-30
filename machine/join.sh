#!/usr/bin/env bash
# Connect this machine to an ANA Hub. Installs only the Machine agent; the Hub then sets the
# machine up (Docker, gVisor, network guard, sandbox image) by sending machine/install.sh.
#
# Get this script from the Hub page (Machines → Add machine). The Hub fills in the variables
# at the top, including a one-time join token, so the usual way to run it is one of:
#   curl -fsSL '<hub>/machine/join.sh?token=…' | sudo bash                 # on the machine
#   curl -fsSL '<hub>/machine/join.sh?token=…' | ssh <machine> sudo bash   # from your PC
set -euo pipefail

# Everything runs inside main so bash has read the whole script before any command can
# consume stdin (the script itself usually arrives on stdin).
main() {
HUB=${ANA_JOIN_HUB:-}
TOKEN=${ANA_JOIN_TOKEN:-}
NAME=${ANA_JOIN_NAME:-}
TUNNEL=${ANA_JOIN_TUNNEL:-}
while [ $# -gt 0 ]; do
  case $1 in
    --hub) HUB=$2; shift 2 ;;
    --token) TOKEN=$2; shift 2 ;;
    --name) NAME=$2; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

PREFIX=/opt/ana-machine
CONF=/etc/ana-machine
NODE_VERSION=24.21.0
log() { printf '[ana-join] %s\n' "$*"; }
die() { printf '[ana-join] ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run as root (sudo)"
[ -n "$HUB" ] && [ -n "$TOKEN" ] || die "get this script from the Hub page — it carries the hub address and a join token"
[ -d /run/systemd/system ] || die "systemd is required"
case $(uname -m) in
  x86_64) NODE_ARCH=x64; NODE_SHA=fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6 ;;
  aarch64) NODE_ARCH=arm64; NODE_SHA=6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2 ;;
  *) die "unsupported CPU $(uname -m)" ;;
esac

need=()
for c in curl xz ssh; do command -v $c >/dev/null || need+=("$c"); done
if [ ${#need[@]} -gt 0 ]; then
  command -v apt-get >/dev/null || die "missing: ${need[*]}"
  log "installing: curl xz-utils openssh-client"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates xz-utils openssh-client >/dev/null
fi

install -d -m 0755 "$PREFIX" "$CONF"

# ---- Node runtime for the agent (pinned, checksum-verified) ------------------------
if [ "$("$PREFIX/node/bin/node" --version 2>/dev/null)" != "v$NODE_VERSION" ]; then
  log "installing Node $NODE_VERSION for the agent"
  tmp=$(mktemp -d)
  f=node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$f" -o "$tmp/$f"
  echo "$NODE_SHA  $tmp/$f" | sha256sum -c --quiet - || die "Node download checksum mismatch"
  rm -rf "$PREFIX/node" && mkdir -p "$PREFIX/node"
  tar -xJf "$tmp/$f" -C "$PREFIX/node" --strip-components=1
  rm -rf "$tmp"
fi
NODE=$PREFIX/node/bin/node

# ---- SSH tunnel to a Hub that is not reachable directly ----------------------------
if [ -n "$TUNNEL" ]; then
  [[ $TUNNEL =~ ^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([0-9]+)$ ]] || die "bad tunnel spec"
  T_USER=${BASH_REMATCH[1]}; T_HOST=${BASH_REMATCH[2]}; T_PORT=${BASH_REMATCH[3]}
  HUB_PORT=${ANA_JOIN_TUNNEL_HUBPORT:?}
  log "setting up the SSH tunnel to the Hub ($T_USER@$T_HOST:$T_PORT)"
  umask 077
  printf '%s\n' "${ANA_JOIN_TUNNEL_KEY:?}" | sed '/^$/d' > "$CONF/tunnel.key"
  printf '%s' "${ANA_JOIN_TUNNEL_KNOWN_HOSTS:-}" > "$CONF/tunnel_known_hosts"
  umask 022
  install -d -m 0755 "$PREFIX/agent"
  printf '%s\n' "${ANA_JOIN_TUNNEL_JS:?}" > "$PREFIX/agent/tunnel.js"
  cat > "$CONF/tunnel.env" <<ENV
TUNNEL_USER=$T_USER
TUNNEL_HOST=$T_HOST
TUNNEL_PORT=$T_PORT
LOCAL_PORT=$HUB_PORT
TUNNEL_KEY=$CONF/tunnel.key
KNOWN_HOSTS=$CONF/tunnel_known_hosts
ENV
  cat > /etc/systemd/system/ana-machine-tunnel.service <<UNIT
[Unit]
Description=ANA machine — connection to the Hub over SSH (forced command, no port forwarding)
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=$CONF/tunnel.env
ExecStart=$NODE $PREFIX/agent/tunnel.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable -q ana-machine-tunnel.service
  systemctl restart ana-machine-tunnel.service
  for i in $(seq 1 30); do curl -fsS "$HUB/api/health" >/dev/null 2>&1 && break; sleep 1; done
  curl -fsS "$HUB/api/health" >/dev/null || { journalctl -u ana-machine-tunnel -n 20 --no-pager >&2; die "the Hub is not reachable through the tunnel"; }
fi

curl -fsS "$HUB/api/health" >/dev/null || die "the Hub is not reachable at $HUB"

# ---- agent + machine key + registration -------------------------------------------
install -d -m 0755 "$PREFIX/agent"
curl -fsSL "$HUB/machine/agent.js" -o "$PREFIX/agent/agent.js.new"
echo "${ANA_JOIN_AGENT_SHA256:?}  $PREFIX/agent/agent.js.new" | sha256sum -c --quiet - || die "agent download checksum mismatch"
mv "$PREFIX/agent/agent.js.new" "$PREFIX/agent/agent.js"

if [ ! -s "$CONF/machine.key" ]; then
  log "creating the machine key"
  (umask 077; "$NODE" -e '
    const { generateKeyPairSync } = require("crypto");
    const { privateKey } = generateKeyPairSync("ed25519");
    process.stdout.write(privateKey.export({ type: "pkcs8", format: "pem" }));' > "$CONF/machine.key")
fi

log "registering with the Hub as ${NAME:-this machine}"
id=$(TOKEN="$TOKEN" KEY="$CONF/machine.key" HUB="$HUB" "$NODE" -e '
  const fs = require("fs"), os = require("os"), crypto = require("crypto");
  const pub = crypto.createPublicKey(fs.readFileSync(process.env.KEY)).export({ type: "spki", format: "pem" });
  fetch(process.env.HUB + "/machine/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: process.env.TOKEN, pubkey: pub, hostname: os.hostname() }) })
    .then(async (r) => { const b = await r.json(); if (!r.ok) throw new Error(b.error || r.status); process.stdout.write(b.id); })
    .catch((e) => { console.error(String(e.message || e)); process.exit(1); });') || die "registration failed"

# agent.json pins the Hub's identity key: the agent refuses a Hub that cannot prove it.
(umask 077; HUB="$HUB" ID="$id" HUB_KEY="${ANA_JOIN_HUB_KEY:?}" "$NODE" -e '
  process.stdout.write(JSON.stringify({ hub: process.env.HUB, id: process.env.ID, hubKey: process.env.HUB_KEY }, null, 1) + "\n");' > "$CONF/agent.json")

cat > /etc/systemd/system/ana-machine.service <<UNIT
[Unit]
Description=ANA machine agent (connects to the ANA Hub)
After=network-online.target docker.service ana-machine-tunnel.service
Wants=network-online.target

[Service]
ExecStart=$NODE $PREFIX/agent/agent.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q ana-machine.service
systemctl restart ana-machine.service

log "connected as $id. The Hub now sets this machine up — watch the progress on the Hub page."
}
main "$@"
