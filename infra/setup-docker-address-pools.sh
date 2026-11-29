#!/usr/bin/env bash
# Enlarge Docker's address pools so >= 100 workspace networks can exist (spec #64). Idempotent. Run as root on the VPS.
# Pool: 10.200.0.0/15 carved into /24s = 512 networks (the Docker default hands out /16s from 172.17-31 + /20s from 192.168: ~31 nets).
# Why this block: outside 172.17-31 (docker0/compose), 192.168 (home/office), 10.0.0.0/16-ish (Hetzner private networks default),
# 100.64/10 (CGNAT). If YOUR private network uses 10.200.0.0/15, edit docker-daemon.json first.
# Existing networks keep their subnets; only new ones use the pool. Egress rules match bridge names (rfyws+), so no firewall change.
# DOWNTIME: dockerd must restart. With "live-restore": true (set here) running containers survive a restart, but live-restore
# itself only takes effect after this first restart, so this FIRST restart still restarts containers: do it before class
# (~10-30 s, workspaces reconnect; hibernated ones are untouched). Later restarts keep containers up.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); CONF=/etc/docker/daemon.json
command -v jq >/dev/null || { echo "needs jq" >&2; exit 1; }
cur=$([[ -f $CONF ]] && cat $CONF || echo '{}')
new=$(echo "$cur" | jq -S --slurpfile w "$HERE/docker-daemon.json" '. * $w[0]')
if [[ "$(echo "$cur" | jq -S .)" == "$new" ]]; then echo "already configured: $CONF"; exit 0; fi
[[ "${1:-}" == "--dry-run" ]] && { echo "$new"; exit 0; }
cp -a "$CONF" "$CONF.bak.$(date +%s)" 2>/dev/null || true
echo "$new" > "$CONF"
systemctl restart docker
echo "restarted docker; verify: infra/check-address-pools.sh"
