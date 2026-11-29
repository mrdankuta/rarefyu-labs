#!/usr/bin/env bash
# Workspace network egress lockdown (spec #56 / #61).
#
# Workspace containers may reach DNS and the PUBLIC internet only. They may NOT reach:
#   - the cloud metadata address / link-local (169.254.0.0/16)
#   - private, CGNAT, loopback, benchmark, multicast/reserved ranges
#   - the host itself (loopback, Docker gateways, public IP): nothing but replies to host-initiated flows
#   - other workspaces
#
# SCOPE: rules match on the INTERFACE a packet came from / goes to, never on subnets. The Docker driver
# gives every workspace network a bridge named rfyws<10 hex> (com.docker.network.bridge.name), and the rules
# match `rfyws+` only. So compose networks (web/postgres), docker0, the API (host network), Caddy and SSH are
# never matched, whatever address pools Docker uses, and enlarging the pools (#64) needs no change here.
#
#   sudo infra/egress-lockdown.sh            # apply (idempotent, safe to re-run)
#   sudo infra/egress-lockdown.sh --remove   # undo: remove every rule and chain this script made
#       infra/egress-lockdown.sh --check     # print the rules, change nothing (no root needed)
#
# Config (env):
#   RFY_BRIDGE_PREFIX bridge-name prefix of workspace networks. Must equal BRIDGE_PREFIX in
#                     apps/api/src/drivers/docker.ts. Default rfyws
#   RFY_DNS_SERVERS   resolvers workspaces use (infra/workspace-resolv.conf). Default 1.1.1.1 9.9.9.9
#   IPTABLES / IP6TABLES   binaries (default: iptables / ip6tables; on Ubuntu/Debian these are the nft backend)
#
# Rules live in our own chains (RFY-EGRESS, RFY-INPUT) hooked first into DOCKER-USER and INPUT, so Docker
# restarts (which rebuild its chains) only need this script re-run: infra/egress-lockdown.service does that.
set -euo pipefail

BR="${RFY_BRIDGE_PREFIX:-rfyws}"
DNS_SERVERS="${RFY_DNS_SERVERS:-1.1.1.1 9.9.9.9}"
IPT="${IPTABLES:-iptables}"
IPT6="${IP6TABLES:-ip6tables}"
DNS_SERVERS="${DNS_SERVERS//,/ }"

# Destinations a workspace must never reach (everything non-public).
DENY_DST=(
  0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12
  192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4
)

MODE=apply
case "${1:-}" in
  "" ) ;;
  --remove) MODE=remove ;;
  --check|--dry-run) MODE=check ;;
  -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
  *) echo "usage: $0 [--check|--remove]" >&2; exit 2 ;;
esac

cidr_ok() { [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]]; }
for c in $DNS_SERVERS; do cidr_ok "$c/32" || { echo "bad DNS server: $c" >&2; exit 2; }; done
[[ "$BR" =~ ^[a-z][a-z0-9]{1,9}$ ]] || { echo "bad RFY_BRIDGE_PREFIX: $BR" >&2; exit 2; }

# Emit the v4 rules as iptables args, one rule per line: "<chain> <args...>"
rules_v4() {
  local d s
  # Forwarded traffic coming out of a workspace bridge (DOCKER-USER -> RFY-EGRESS)
  echo "RFY-EGRESS -i $BR+ -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"   # replies; a workspace cannot start these
  for s in $DNS_SERVERS; do   # explicit DNS allowance first (also works for a private resolver)
    echo "RFY-EGRESS -i $BR+ -d $s -p udp --dport 53 -j RETURN"
    echo "RFY-EGRESS -i $BR+ -d $s -p tcp --dport 53 -j RETURN"
  done
  echo "RFY-EGRESS -i $BR+ -o $BR+ -j DROP"            # workspace -> another workspace
  for d in "${DENY_DST[@]}"; do echo "RFY-EGRESS -i $BR+ -d $d -j DROP"; done
  # Everything else (public internet) falls through to Docker's own rules.
  # Traffic from workspaces to the host itself (INPUT): replies to host-initiated flows only.
  echo "RFY-INPUT -i $BR+ -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  echo "RFY-INPUT -i $BR+ -j DROP"
}

# IPv6: Docker's default is no IPv6 for containers. Defence in depth: drop every v6 packet from or
# forwarded to a workspace bridge. (If you ever enable Docker IPv6, workspaces still get none.)
rules_v6() {
  echo "RFY-EGRESS6 -i $BR+ -j DROP"
  echo "RFY-EGRESS6 -o $BR+ -j DROP"
  echo "RFY-INPUT6 -i $BR+ -j DROP"
}

if [ "$MODE" = check ]; then
  echo "# mode=check: nothing is applied. workspace bridges: $BR+ | dns: $DNS_SERVERS"
  echo "# hooks:"
  echo "$IPT -I DOCKER-USER 1 -j RFY-EGRESS"
  echo "$IPT -I INPUT 1 -j RFY-INPUT"
  echo "# chains (flushed + rebuilt on every apply):"
  rules_v4 | sed "s|^|$IPT -A |"
  echo "# IPv6:"
  echo "$IPT6 -I FORWARD 1 -j RFY-EGRESS6"
  echo "$IPT6 -I INPUT 1 -j RFY-INPUT6"
  rules_v6 | sed "s|^|$IPT6 -A |"
  exit 0
fi

[ "$(id -u)" = 0 ] || { echo "run as root (or use --check)" >&2; exit 1; }

# unhook (loop: remove every duplicate), flush, delete a chain. Quiet when absent.
drop_chain() { # bin parent chain
  local bin="$1" parent="$2" chain="$3"
  while "$bin" -C "$parent" -j "$chain" 2>/dev/null; do "$bin" -D "$parent" -j "$chain"; done
  if "$bin" -L "$chain" -n >/dev/null 2>&1; then "$bin" -F "$chain"; "$bin" -X "$chain"; fi
}
ensure_chain() { "$1" -N "$2" 2>/dev/null || "$1" -F "$2"; }

remove_all() {
  drop_chain "$IPT" DOCKER-USER RFY-EGRESS
  drop_chain "$IPT" INPUT RFY-INPUT
  if command -v "$IPT6" >/dev/null 2>&1; then
    drop_chain "$IPT6" FORWARD RFY-EGRESS6
    drop_chain "$IPT6" INPUT RFY-INPUT6
  fi
}

if [ "$MODE" = remove ]; then remove_all; echo "egress lockdown removed"; exit 0; fi

# Apply. Docker creates DOCKER-USER when it starts; make sure it exists (Docker keeps an existing one).
command -v "$IPT" >/dev/null || { echo "$IPT not found (apt install iptables)" >&2; exit 1; }
"$IPT" -N DOCKER-USER 2>/dev/null || true
if ! "$IPT" -C FORWARD -j DOCKER-USER 2>/dev/null; then
  echo "note: FORWARD does not jump to DOCKER-USER yet (Docker not started?). Start Docker, then re-run." >&2
fi
ensure_chain "$IPT" RFY-EGRESS
ensure_chain "$IPT" RFY-INPUT
rules_v4 | while read -r chain args; do "$IPT" -A "$chain" $args; done
while "$IPT" -C DOCKER-USER -j RFY-EGRESS 2>/dev/null; do "$IPT" -D DOCKER-USER -j RFY-EGRESS; done
while "$IPT" -C INPUT -j RFY-INPUT 2>/dev/null; do "$IPT" -D INPUT -j RFY-INPUT; done
"$IPT" -I DOCKER-USER 1 -j RFY-EGRESS
"$IPT" -I INPUT 1 -j RFY-INPUT

if command -v "$IPT6" >/dev/null 2>&1; then
  ensure_chain "$IPT6" RFY-EGRESS6
  ensure_chain "$IPT6" RFY-INPUT6
  rules_v6 | while read -r chain args; do "$IPT6" -A "$chain" $args; done
  while "$IPT6" -C FORWARD -j RFY-EGRESS6 2>/dev/null; do "$IPT6" -D FORWARD -j RFY-EGRESS6; done
  while "$IPT6" -C INPUT -j RFY-INPUT6 2>/dev/null; do "$IPT6" -D INPUT -j RFY-INPUT6; done
  "$IPT6" -I FORWARD 1 -j RFY-EGRESS6
  "$IPT6" -I INPUT 1 -j RFY-INPUT6
else
  echo "warning: $IPT6 not found: IPv6 rules NOT applied (keep Docker IPv6 disabled)" >&2
fi
# Guard: a workspace network that does NOT use a $BR* bridge (created before the driver change) is not covered.
if command -v docker >/dev/null 2>&1; then
  for n in $(docker network ls --filter label=rfy.workspace --format '{{.Name}}' 2>/dev/null); do
    b="$(docker network inspect --format '{{index .Options "com.docker.network.bridge.name"}}' "$n" 2>/dev/null || true)"
    case "$b" in "$BR"*) ;; *) echo "WARNING: workspace network $n is not on a $BR* bridge, so it is NOT locked down: destroy and recreate that workspace" >&2 ;; esac
  done
fi
echo "egress lockdown applied (workspace bridges: $BR+)"
