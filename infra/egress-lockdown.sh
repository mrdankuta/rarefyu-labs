#!/usr/bin/env bash
# Workspace network egress lockdown (spec #56 / #61).
#
# Workspace containers may reach DNS and the PUBLIC internet only. They may NOT reach:
#   - the cloud metadata address / link-local (169.254.0.0/16)
#   - private, CGNAT, loopback, benchmark, multicast/reserved ranges
#   - the host itself (loopback, Docker gateways, public IP): nothing but replies to host-initiated flows
#   - other workspaces' networks (all workspace networks live in RFY_POOLS)
#
#   sudo infra/egress-lockdown.sh            # apply (idempotent, safe to re-run)
#   sudo infra/egress-lockdown.sh --remove   # undo: remove every rule and chain this script made
#       infra/egress-lockdown.sh --check     # print the rules, change nothing (no root needed)
#
# Config (env):
#   RFY_POOLS         space/comma separated CIDRs: every subnet Docker may give a workspace network.
#                     MUST equal the "default-address-pools" bases in /etc/docker/daemon.json (see
#                     docs/labs-platform/vps-deploy-notes.md). Default: Docker's built-in pools.
#   RFY_DNS_SERVERS   public resolvers workspaces use (infra/workspace-resolv.conf). Default 1.1.1.1 9.9.9.9
#   RFY_EXEMPT_SRC    subnets inside RFY_POOLS that are NOT workspaces (e.g. the compose network) and
#                     must be left alone. Default: none.
#   IPTABLES / IP6TABLES   binaries (default: iptables / ip6tables; on Ubuntu/Debian these are the nft backend)
#
# Rules live in our own chains (RFY-EGRESS, RFY-INPUT) hooked first into DOCKER-USER and INPUT, so Docker
# restarts (which rebuild its chains) only need this script re-run: infra/egress-lockdown.service does that.
set -euo pipefail

POOLS="${RFY_POOLS:-172.16.0.0/12 192.168.0.0/16}"
DNS_SERVERS="${RFY_DNS_SERVERS:-1.1.1.1 9.9.9.9}"
EXEMPT="${RFY_EXEMPT_SRC:-}"
IPT="${IPTABLES:-iptables}"
IPT6="${IP6TABLES:-ip6tables}"
POOLS="${POOLS//,/ }"; DNS_SERVERS="${DNS_SERVERS//,/ }"; EXEMPT="${EXEMPT//,/ }"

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
for c in $POOLS $EXEMPT; do cidr_ok "$c" || { echo "bad CIDR in RFY_POOLS/RFY_EXEMPT_SRC: $c" >&2; exit 2; }; done
for c in $DNS_SERVERS; do cidr_ok "$c/32" || { echo "bad DNS server: $c" >&2; exit 2; }; done
[ -n "$POOLS" ] || { echo "RFY_POOLS is empty" >&2; exit 2; }

# Emit the v4 rules as iptables args, one rule per line: "<chain> <args...>"
rules_v4() {
  local p q e d s
  # Forwarded traffic (DOCKER-USER -> RFY-EGRESS)
  for e in $EXEMPT; do echo "RFY-EGRESS -s $e -j RETURN"; done
  for p in $POOLS; do
    for q in $POOLS; do echo "RFY-EGRESS -s $p -d $q -j DROP"; done   # workspace <-> workspace (and gateways)
    for d in "${DENY_DST[@]}"; do echo "RFY-EGRESS -s $p -d $d -j DROP"; done
    for s in $DNS_SERVERS; do
      echo "RFY-EGRESS -s $p -d $s -p udp --dport 53 -j RETURN"
      echo "RFY-EGRESS -s $p -d $s -p tcp --dport 53 -j RETURN"
    done
  done
  # Everything else (public internet) falls through to Docker's own rules.
  # Traffic from workspaces to the host itself (INPUT): replies to host-initiated flows only.
  for e in $EXEMPT; do echo "RFY-INPUT -s $e -j RETURN"; done
  for p in $POOLS; do
    echo "RFY-INPUT -s $p -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
    echo "RFY-INPUT -s $p -j DROP"
  done
}

# IPv6: Docker's default is no IPv6 for containers. Defence in depth: drop every v6 packet from or
# forwarded for Docker bridges. (If you ever enable Docker IPv6, workspaces still get none.)
rules_v6() {
  echo "RFY-EGRESS6 -i br-+ -j DROP"
  echo "RFY-EGRESS6 -i docker0 -j DROP"
  echo "RFY-EGRESS6 -o br-+ -j DROP"
  echo "RFY-EGRESS6 -o docker0 -j DROP"
  echo "RFY-INPUT6 -i br-+ -j DROP"
  echo "RFY-INPUT6 -i docker0 -j DROP"
}

if [ "$MODE" = check ]; then
  echo "# mode=check: nothing is applied. pools: $POOLS | dns: $DNS_SERVERS | exempt: ${EXEMPT:-none}"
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
echo "egress lockdown applied (pools: $POOLS)"
