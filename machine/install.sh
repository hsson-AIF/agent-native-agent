#!/usr/bin/env bash
# ANA machine bootstrap — installs everything a machine needs to run ANA sandboxes.
# Safe to run again: each step checks first and only does what is missing.
#
#   sudo bash machine/install.sh [options]
#     --runtime auto|runsc|kata|runc   sandbox runtime (auto: kata if already installed and KVM works, else gVisor)
#     --source <git url>  --ref <ref>  where the sandbox image is built from
#     --hub <url> --token <join token> register this machine with a Hub (P1; until then tools only)
#     --allow-docker-restart           allow restarting docker to register a runtime even when
#                                      other (non-ANA) containers are running on this machine
#     --dry-run                        print what would change, change nothing
#
# What it sets up: base packages · Docker Engine · sandbox runtime (gVisor by default) ·
# docker network ana-sbx · host network guard · image ana-sandbox:<ref> · /etc/ana-machine/machine.env
set -euo pipefail

RUNTIME=auto
SOURCE=https://github.com/hsson-AIF/agent-native-agent.git
REF=feat/sandboxed-agent-runners
HUB='' TOKEN='' ALLOW_RESTART=0 DRY=0
PREFIX=/opt/ana-machine
CONF_DIR=/etc/ana-machine
TEST_IMAGE=busybox:1.36

log()  { printf '[ana-machine] %s\n' "$*"; }
die()  { printf '[ana-machine] ERROR: %s\n' "$*" >&2; exit 1; }
run()  { if [ "$DRY" = 1 ]; then log "would run: $*"; else "$@"; fi; }

while [ $# -gt 0 ]; do
  case "$1" in
    --runtime) RUNTIME=$2; shift 2 ;;
    --source) SOURCE=$2; shift 2 ;;
    --ref) REF=$2; shift 2 ;;
    --hub) HUB=$2; shift 2 ;;
    --token) TOKEN=$2; shift 2 ;;
    --allow-docker-restart) ALLOW_RESTART=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n 2,16p "$0"; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done
case "$RUNTIME" in auto|runsc|kata|runc) ;; *) die "--runtime: auto, runsc, kata or runc" ;; esac

# ---- 0. preflight -------------------------------------------------------------
[ "$(id -u)" = 0 ] || die "run as root (sudo)"
[ -r /etc/os-release ] || die "no /etc/os-release"
. /etc/os-release
case "$ID:${VERSION_ID:-}" in
  ubuntu:22.04|ubuntu:24.04|debian:12) ;;
  *) die "unsupported OS $ID ${VERSION_ID:-} (Ubuntu 22.04/24.04, Debian 12)" ;;
esac
ARCH=$(dpkg --print-architecture)
case "$ARCH" in amd64|arm64) ;; *) die "unsupported arch $ARCH" ;; esac
command -v systemctl >/dev/null || die "systemd is required"
log "machine $(hostname) · $PRETTY_NAME · $ARCH · $(nproc) cpu · $(awk '/MemTotal/{printf "%.0f GiB", $2/1048576}' /proc/meminfo)"
export DEBIAN_FRONTEND=noninteractive

# ---- 1. base packages ---------------------------------------------------------
need=()
for p in ca-certificates curl gnupg git jq; do dpkg -s "$p" >/dev/null 2>&1 || need+=("$p"); done
if [ ${#need[@]} -gt 0 ]; then
  log "installing base packages: ${need[*]}"
  run apt-get update -qq
  run apt-get install -y -qq "${need[@]}"
fi

# ---- 2. Docker Engine ---------------------------------------------------------
FRESH_DOCKER=0
if ! command -v docker >/dev/null; then
  log "installing Docker Engine (download.docker.com)"
  run install -m 0755 -d /etc/apt/keyrings
  run curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
  run chmod a+r /etc/apt/keyrings/docker.asc
  if [ "$DRY" = 0 ]; then
    echo "deb [arch=$ARCH signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" \
      > /etc/apt/sources.list.d/docker.list
  fi
  run apt-get update -qq
  run apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin
  FRESH_DOCKER=1
fi
run systemctl enable --now docker >/dev/null
if [ "$DRY" = 0 ]; then docker info >/dev/null || die "docker is not running"; fi

# Restarting docker restarts every container on the machine. Never do that by surprise.
other_containers() { docker ps --format '{{.Label "ana.sandbox"}}' 2>/dev/null | grep -vc '^1$' || true; }
may_restart_docker() {
  [ "$FRESH_DOCKER" = 1 ] && return 0
  [ "$ALLOW_RESTART" = 1 ] && return 0
  [ "$(other_containers)" = 0 ] && return 0
  return 1
}
has_runtime() { docker info --format '{{json .Runtimes}}' 2>/dev/null | jq -e --arg r "$1" 'has($r)' >/dev/null; }
kvm_ok() { [ -c /dev/kvm ] && grep -Eqw 'vmx|svm' /proc/cpuinfo; }

# ---- 3. sandbox runtime -------------------------------------------------------
if [ "$RUNTIME" = auto ]; then
  if has_runtime kata && kvm_ok; then RUNTIME=kata; else RUNTIME=runsc; fi
  log "runtime: $RUNTIME (auto)"
fi
case "$RUNTIME" in
  kata)
    has_runtime kata || die "kata is not registered in docker; install Kata Containers first or use --runtime runsc"
    kvm_ok || die "kata needs KVM (/dev/kvm and vmx/svm); in a VM enable nested virtualization (cpu type host)"
    ;;
  runsc)
    if ! command -v runsc >/dev/null; then
      log "installing gVisor (runsc) from gvisor.dev"
      run curl -fsSL https://gvisor.dev/archive.key -o /tmp/gvisor.key
      run gpg --batch --yes --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg /tmp/gvisor.key
      if [ "$DRY" = 0 ]; then
        echo "deb [arch=$ARCH signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
          > /etc/apt/sources.list.d/gvisor.list
      fi
      run apt-get update -qq
      run apt-get install -y -qq runsc
    fi
    if ! has_runtime runsc; then
      may_restart_docker || die "registering runsc needs a docker restart, and $(other_containers) other container(s) are running here. Re-run with --allow-docker-restart when that is acceptable."
      log "registering runsc in /etc/docker/daemon.json and restarting docker"
      run runsc install          # merges into daemon.json, keeps other runtimes
      run systemctl restart docker
    fi
    ;;
  runc)
    log "WARNING: runc shares the host kernel — use only for function checks, never with permission bypass"
    ;;
esac

# ---- 4. runtime smoke test ----------------------------------------------------
if [ "$DRY" = 0 ]; then
  log "checking runtime $RUNTIME"
  out=$(docker run --rm --runtime "$RUNTIME" --network none "$TEST_IMAGE" uname -r 2>&1) \
    || die "runtime $RUNTIME failed: $out"
  log "runtime $RUNTIME ok (kernel seen inside: $out)"
fi

# ---- 5. sandbox network -------------------------------------------------------
if ! docker network inspect ana-sbx >/dev/null 2>&1; then
  log "creating docker network ana-sbx (no container-to-container traffic)"
  run docker network create \
    -o com.docker.network.bridge.name=br-ana \
    -o com.docker.network.bridge.enable_icc=false \
    ana-sbx >/dev/null
fi

# ---- 5b. host network guard --------------------------------------------------
# Sandboxes may reach the internet but not private ranges, this machine, or each other, and nothing
# from the LAN may open a connection into them. Done on the host so it works for every runtime
# (gVisor has no iptables inside the sandbox). Re-applied at boot and after docker restarts.
install_host_guard() {
  cat > /usr/local/sbin/ana-host-netguard <<'GUARD'
#!/bin/sh
# Managed by ANA machine/install.sh. Rules for the ana-sbx bridge (br-ana).
set -e
# Runs before docker at boot, so make sure DOCKER-USER exists; docker keeps its rules and links it.
iptables -N DOCKER-USER 2>/dev/null || true
iptables -N ANA-SBX 2>/dev/null || iptables -F ANA-SBX
iptables -A ANA-SBX -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
for n in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 224.0.0.0/4 $ANA_BLOCK_EXTRA; do
  iptables -A ANA-SBX -i br-ana -d "$n" -j REJECT
done
iptables -A ANA-SBX -o br-ana -m conntrack --ctstate NEW -j DROP
iptables -A ANA-SBX -j RETURN
iptables -C DOCKER-USER -j ANA-SBX 2>/dev/null || iptables -I DOCKER-USER -j ANA-SBX
iptables -C INPUT -i br-ana -m conntrack --ctstate NEW -j REJECT 2>/dev/null || iptables -I INPUT -i br-ana -m conntrack --ctstate NEW -j REJECT
GUARD
  chmod 755 /usr/local/sbin/ana-host-netguard
  cat > /etc/systemd/system/ana-netguard.service <<'UNIT'
[Unit]
Description=ANA sandbox network guard (iptables for br-ana)
# Before docker: containers with a restart policy come up only after the rules are in place.
Before=docker.service
PartOf=docker.service
After=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
EnvironmentFile=-/etc/ana-machine/netguard.env
ExecStart=/usr/local/sbin/ana-host-netguard

[Install]
WantedBy=multi-user.target docker.service
UNIT
  systemctl daemon-reload
  systemctl enable --now ana-netguard.service >/dev/null
  systemctl restart ana-netguard.service
}
log "installing host network guard (ana-netguard.service)"
if [ "$DRY" = 0 ]; then
  install_host_guard
  iptables -C DOCKER-USER -j ANA-SBX >/dev/null 2>&1 || die "host network guard did not apply"
fi
# Public resolvers for sandboxes: docker's embedded DNS does not work under gVisor, and the
# LAN resolver is a private address the guard blocks.
if [ "$DRY" = 0 ]; then
  install -d -m 0755 "$CONF_DIR"
  printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\noptions timeout:2 attempts:2\n' > "$CONF_DIR/resolv.conf"
  chmod 644 "$CONF_DIR/resolv.conf"
fi

# ---- 6. sandbox image ---------------------------------------------------------
SRC=$PREFIX/src
TAG=ana-sandbox:$(printf '%s' "$REF" | tr -c 'A-Za-z0-9_.-' '-' | cut -c1-100)
if [ ! -d "$SRC/.git" ]; then
  log "cloning $SOURCE"
  run install -d -m 0755 "$PREFIX"
  run git clone -q "$SOURCE" "$SRC"
fi
run git -C "$SRC" fetch -q origin "$REF"
run git -C "$SRC" checkout -q --detach FETCH_HEAD
REV=$( [ "$DRY" = 1 ] && echo dry-run || git -C "$SRC" rev-parse --short HEAD )
if [ "$DRY" = 1 ] || [ "$(docker image inspect -f '{{index .Config.Labels "ana.rev"}}' "$TAG" 2>/dev/null)" != "$REV" ]; then
  log "building $TAG from $REF ($REV)"
  run docker build -q -f "$SRC/sandbox/Dockerfile" --label "ana.rev=$REV" -t "$TAG" "$SRC" >/dev/null
  run docker tag "$TAG" ana-sandbox:current
else
  log "image $TAG is up to date ($REV)"
fi

# ---- 7. machine config --------------------------------------------------------
run install -d -m 0755 "$CONF_DIR"   # no secrets here; run.sh reads it as a docker-group user
if [ "$DRY" = 0 ]; then
  umask 022
  cat > "$CONF_DIR/machine.env" <<CONF
# written by machine/install.sh — $(date -u +%FT%TZ)
ANA_RUNTIME=$RUNTIME
ANA_IMAGE=ana-sandbox:current
ANA_IMAGE_REV=$REV
ANA_NETWORK=ana-sbx
ANA_HOST_NETGUARD=1
ANA_RESOLV=$CONF_DIR/resolv.conf
ANA_HUB_URL=$HUB
CONF
fi

# ---- 8. Hub registration ------------------------------------------------------
if [ -n "$HUB" ]; then
  [ -n "$TOKEN" ] || die "--hub needs --token"
  # P1: download the machine agent from the Hub, exchange the join token for a machine key,
  # install ana-machine.service. The Hub is not built yet, so stop here on purpose.
  log "Hub registration is not available yet (P1). Tools are installed; re-run with --hub when the Hub is up."
fi

log "done — runtime $RUNTIME, image ana-sandbox:current ($REV), network ana-sbx"
log "start a sandbox:  $SRC/sandbox/run.sh <name>-ana <port>"
