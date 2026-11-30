#!/usr/bin/env bash
# Run one ANA sandbox by hand (P0, before the Hub exists).
#   sandbox/run.sh <name>-ana <host-port> [runsc|kata|runc]
# Defaults come from /etc/ana-machine/machine.env (written by machine/install.sh).
# The dashboard is published on the host's 127.0.0.1 only. Open it through an SSH tunnel:
#   ssh -L <port>:127.0.0.1:<port> <host>   →   http://localhost:<port>
# Env: IMAGE (ana-sandbox:dev) · CPUS (2) · MEMORY (3g) · PIDS (512) · HOST_PUBLIC_IPS (host's public IPs to block)
# Prepare the machine first with machine/install.sh (Docker, runtime, network ana-sbx, image).
set -euo pipefail
[ -r /etc/ana-machine/machine.env ] && . /etc/ana-machine/machine.env
NAME=${1:?usage: run.sh <name>-ana <host-port> [runsc|kata|runc]}
PORT=${2:?usage: run.sh <name>-ana <host-port> [runsc|kata|runc]}
RUNTIME=${3:-${ANA_RUNTIME:-runsc}}
IMAGE=${IMAGE:-${ANA_IMAGE:-ana-sandbox:current}}
MEMORY=${MEMORY:-${ANA_SANDBOX_MEMORY:-3g}}
case "$NAME" in *-ana) ;; *) echo "name must end with -ana" >&2; exit 64 ;; esac
case "$RUNTIME" in runsc|kata|runc) ;; *) echo "runtime: runsc, kata or runc (kata-fc has no virtiofs)" >&2; exit 64 ;; esac
docker network inspect ana-sbx >/dev/null 2>&1 || { echo "network ana-sbx missing — run machine/install.sh first" >&2; exit 69; }

# Network guard: on the host (machine/install.sh) when available, else inside the container.
# gVisor has no iptables inside the sandbox, so runsc requires the host guard.
if [ "${ANA_HOST_NETGUARD:-0}" = 1 ]; then
  guard=(-e ANA_NETGUARD=host --cap-add SETUID --cap-add SETGID
         -v "${ANA_RESOLV:-/etc/ana-machine/resolv.conf}:/etc/resolv.conf:ro")
else
  [ "$RUNTIME" = runsc ] && { echo "runsc needs the host network guard — run machine/install.sh" >&2; exit 69; }
  guard=(-e ANA_NETGUARD=1 -e HOST_PUBLIC_IPS="${HOST_PUBLIC_IPS:-}"
         --cap-add NET_ADMIN --cap-add SETUID --cap-add SETGID --dns 1.1.1.1 --dns 8.8.8.8)
fi

docker run -d \
  --name "sbx-$NAME" --hostname "$NAME" \
  --runtime "$RUNTIME" \
  --restart unless-stopped \
  --label ana.sandbox=1 --label ana.sandbox.name="$NAME" \
  --network ana-sbx \
  --sysctl net.ipv6.conf.all.disable_ipv6=1 \
  -e ANA_NAME="$NAME" "${guard[@]}" \
  -p "127.0.0.1:$PORT:8809" \
  -v "sbx-$NAME-ana:/ana" \
  -v "sbx-$NAME-home:/home/node" \
  --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,size=512m,mode=1777 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --cpus "${CPUS:-2}" --memory "$MEMORY" --memory-swap "$MEMORY" --pids-limit "${PIDS:-512}" \
  --ulimit core=0 --stop-timeout 20 \
  --log-opt max-size=10m --log-opt max-file=3 \
  "$IMAGE"

echo "sandbox sbx-$NAME on 127.0.0.1:$PORT (runtime $RUNTIME)"
