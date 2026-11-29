#!/usr/bin/env bash
# Enlarge Docker's address pools so >= 100 workspace networks can exist (spec #64). Idempotent. Run as root on the VPS.
# usage: infra/setup-docker-address-pools.sh [--dry-run] [--force]
#   --dry-run  print the merged daemon.json and the overlap report; change nothing, restart nothing
#   --force    apply even though the pool overlaps a local route/interface (you have checked it is safe)
#   env DAEMON_JSON=<path> to act on another file (tests); default /etc/docker/daemon.json
#
# Pool: 10.200.0.0/15 carved into /24s = 2^(24-15) = 512 networks (Docker's default hands out /16s from 172.17-31 + /20s
# from 192.168: ~31 nets). Chosen outside 172.17-31 (docker0/compose), 192.168 (home/office), k3s 10.42/10.43, 100.64/10 (CGNAT);
# the script ALSO checks the machine's own routes and interfaces for overlap and refuses if it finds one.
# The existing daemon.json is MERGED, never replaced: other keys (above all "runtimes": {"runsc": ...}, which every
# gVisor workspace needs) are kept; only default-address-pools and live-restore are set. A timestamped backup is kept next
# to it, the result is validated (jq, and `dockerd --validate` when available) before it replaces the file, and if docker does
# not come back after the restart the backup is restored.
# Existing networks keep their subnets; only new ones use the pool. Egress rules match bridge names (rfyws+), so no firewall change.
# DOWNTIME: dockerd must restart. "live-restore": true (set here) lets containers survive LATER restarts, but it only takes
# effect after this first restart, so this FIRST restart still restarts containers: do it before class (~10-30 s, workspaces
# reconnect; hibernated ones are untouched).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); CONF=${DAEMON_JSON:-/etc/docker/daemon.json}
DRY=0; FORCE=0
for a in "$@"; do case "$a" in --dry-run) DRY=1;; --force) FORCE=1;; *) echo "unknown option: $a" >&2; exit 2;; esac; done
command -v jq >/dev/null || { echo "needs jq" >&2; exit 1; }
cur='{}'; [[ -s $CONF ]] && cur=$(cat "$CONF")
echo "$cur" | jq -e 'type == "object"' >/dev/null 2>&1 || { echo "refusing: $CONF is not a valid JSON object; fix it by hand first (nothing changed)" >&2; exit 1; }
new=$(echo "$cur" | jq -S --slurpfile w "$HERE/docker-daemon.json" '. * $w[0]')
if [[ "$(echo "$cur" | jq -S .)" == "$new" ]]; then echo "already configured: $CONF"; exit 0; fi
echo "$cur" | jq -e 'has("default-address-pools")' >/dev/null && echo "note: replacing the existing default-address-pools in $CONF" >&2

# Overlap with anything this machine already routes (private networks, VPNs, existing docker bridges outside the pool).
pool=$(jq -r '.["default-address-pools"][0].base' "$HERE/docker-daemon.json")
if command -v python3 >/dev/null && command -v ip >/dev/null; then
  if ! { ip -o -4 addr show; ip -4 route show; } | python3 -I -c '
import ipaddress, re, sys
pool = ipaddress.ip_network(sys.argv[1]); bad = []
for line in sys.stdin:
    for m in re.findall(r"\b(\d+\.\d+\.\d+\.\d+(?:/\d+)?)\b", line):
        try: n = ipaddress.ip_network(m, strict=False)
        except ValueError: continue
        if n.prefixlen and n.overlaps(pool): bad.append(line.strip())
if bad:
    print("OVERLAP: " + sys.argv[1] + " collides with local networks:", *sorted(set(bad)), sep="\n  ", file=sys.stderr); sys.exit(1)
' "$pool"; then
    [[ $FORCE == 1 ]] || { echo "refusing (use --force if you are sure) - pick another base in infra/docker-daemon.json" >&2; exit 1; }
  fi
else
  echo "warning: python3/ip not found, skipping the local-network overlap check" >&2
fi
[[ $DRY == 1 ]] && { echo "$new"; exit 0; }

tmp=$(mktemp "$CONF.new.XXXXXX"); trap 'rm -f "$tmp"' EXIT
echo "$new" > "$tmp"; jq -e . "$tmp" >/dev/null
if command -v dockerd >/dev/null; then dockerd --validate --config-file "$tmp" >/dev/null || { echo "dockerd rejects the new config; $CONF untouched" >&2; exit 1; }; fi
bak=""; if [[ -f $CONF ]]; then bak="$CONF.bak.$(date +%s)"; cp -a "$CONF" "$bak"; echo "backup: $bak"; fi
chmod --reference="$CONF" "$tmp" 2>/dev/null || chmod 644 "$tmp"
mv "$tmp" "$CONF"; trap - EXIT
if ! systemctl restart docker || ! docker info >/dev/null 2>&1; then
  echo "docker did not come back with the new config: restoring ${bak:-nothing (no previous file)}" >&2
  if [[ -n $bak ]]; then cp -a "$bak" "$CONF"; else rm -f "$CONF"; fi
  systemctl restart docker || true
  exit 1
fi
echo "restarted docker; verify: infra/check-address-pools.sh 120"
