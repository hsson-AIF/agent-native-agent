#!/usr/bin/env bash
# Runs as root inside the container's own network namespace (no host root needed):
#  - outbound: block private, link-local, CGNAT and multicast ranges, and the host's own public IPs
#  - inbound:  the dashboard port only from the docker gateway (the -p 127.0.0.1 publish path)
# Then hands over to the entrypoint as uid 1000 with no capabilities, so the agent cannot undo the rules.
# Fails closed: if a rule cannot be set, the container stops.
set -euo pipefail

if [ "${ANA_NETGUARD:-1}" = "1" ]; then
  PORT=${PORT:-8809}
  iptables -A OUTPUT -o lo -j ACCEPT
  iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 224.0.0.0/4 ${HOST_PUBLIC_IPS:-}; do
    iptables -A OUTPUT -d "$net" -j REJECT
  done
  # default gateway from /proc/net/route (little-endian hex)
  h=$(awk '$2 == "00000000" { print $3; exit }' /proc/net/route)
  [ -n "$h" ] || { echo "[netguard] no default route" >&2; exit 70; }
  GW=$(printf '%d.%d.%d.%d' "0x${h:6:2}" "0x${h:4:2}" "0x${h:2:2}" "0x${h:0:2}")
  iptables -A INPUT -i lo -j ACCEPT
  iptables -A INPUT -p tcp --dport "$PORT" ! -s "$GW" -j DROP
  echo "[netguard] private ranges blocked; :$PORT only from $GW"
elif [ "${ANA_NETGUARD}" = "host" ]; then
  echo "[netguard] guarded by the machine (host rules on br-ana)"
else
  echo "[netguard] disabled (ANA_NETGUARD=0)" >&2
fi

exec setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-all --bounding-set=-all \
  /usr/local/bin/ana-entrypoint
