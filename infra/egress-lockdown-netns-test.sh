#!/usr/bin/env bash
# Behavioural test of infra/egress-lockdown.sh in a throwaway network namespace (no root, no sudo, the host
# firewall is never touched). Simulates: a workspace on an rfyws* bridge, a compose container on br-*, a
# "public internet" namespace, and the host. Run:  infra/egress-lockdown-netns-test.sh
# Needs unprivileged user namespaces, iptables, python3, nsenter.
if [ -z "${RFY_IN_NS:-}" ]; then
  d="$(cd "$(dirname "$0")" && pwd)"
  exec env RFY_IN_NS=1 unshare --user --map-root-user --net --mount --kill-child bash "$0" "$d/egress-lockdown.sh" </dev/null
fi
# runs INSIDE `unshare --user --map-root-user --net --mount`; never touches the real firewall
set -u
SCRIPT="$1"
ip link set lo up
sysctl -qw net.ipv4.ip_forward=1
# child netns: spawn sleepers, move veth peers into them by pid
mkns() { unshare --net sleep 600 >/dev/null 2>&1 </dev/null & echo $!; }
WS=$(mkns); CMP=$(mkns); INET=$(mkns); sleep 0.5
# --- bridges in "host"
ip link add rfywsab12cd34 type bridge; ip addr add 172.31.0.1/24 dev rfywsab12cd34; ip link set rfywsab12cd34 up
ip link add br-comp123456 type bridge;  ip addr add 172.30.0.1/24 dev br-comp123456;  ip link set br-comp123456 up
ip link add docker0 type bridge; ip addr add 172.17.0.1/16 dev docker0; ip link set docker0 up
# --- veths
ip link add vws type veth peer name eth0 netns $WS;   ip link set vws master rfywsab12cd34; ip link set vws up
ip link add vcmp type veth peer name eth0 netns $CMP; ip link set vcmp master br-comp123456; ip link set vcmp up
ip link add eth0 type veth peer name eth0 netns $INET; ip addr add 203.0.113.1/24 dev eth0; ip link set eth0 up
nsenter -t $WS  -n sh -c 'ip link set lo up; ip addr add 172.31.0.2/24 dev eth0; ip link set eth0 up; ip route add default via 172.31.0.1'
nsenter -t $CMP -n sh -c 'ip link set lo up; ip addr add 172.30.0.2/24 dev eth0; ip link set eth0 up; ip route add default via 172.30.0.1'
nsenter -t $INET -n sh -c 'ip link set lo up; ip addr add 203.0.113.2/24 dev eth0; ip link set eth0 up; ip route add default via 203.0.113.1
 for a in 93.184.216.34 1.1.1.1 169.254.169.254 10.0.0.1 192.168.9.9; do ip addr add $a/32 dev lo; done'
for a in 93.184.216.34 1.1.1.1 169.254.169.254 10.0.0.1 192.168.9.9; do ip route add $a/32 via 203.0.113.2; done
# docker-like skeleton: FORWARD -> DOCKER-USER, default ACCEPT forward (docker's masquerade irrelevant here)
iptables -N DOCKER-USER; iptables -A DOCKER-USER -j RETURN; iptables -A FORWARD -j DOCKER-USER
# servers: TCP :80 in inet (all those IPs), :80 in WS and CMP, :8080 in host on gw addresses (api-like)
srv() { nsenter -t $1 -n python3 -c "
import http.server,socketserver,sys
socketserver.TCPServer.allow_reuse_address=True
http.server.ThreadingHTTPServer(('0.0.0.0',$2),http.server.SimpleHTTPRequestHandler).serve_forever()" >/dev/null 2>&1 & }
srv $INET 80; srv $WS 80; srv $CMP 80
python3 -c "
import http.server
http.server.ThreadingHTTPServer(('0.0.0.0',8080),http.server.SimpleHTTPRequestHandler).serve_forever()" >/dev/null 2>&1 &
nsenter -t $INET -n python3 -c "
import socket
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.bind(('0.0.0.0',53))
while 1:
  d,a=s.recvfrom(512);s.sendto(b'pong',a)" >/dev/null 2>&1 &
sleep 1
tcp() { # <pid|0> dst port -> ok/BLOCK
  local pid=$1; local cmd="timeout 3 bash -c 'exec 3<>/dev/tcp/$2/$3'"
  if [ "$pid" = 0 ]; then sh -c "$cmd" 2>/dev/null; else nsenter -t $pid -n sh -c "$cmd" 2>/dev/null; fi
}
udp() { nsenter -t $1 -n python3 -c "
import socket,sys
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(2);s.sendto(b'x',('$2',53))
try: s.recvfrom(10)
except Exception: sys.exit(1)"; }
fails=0
expect() { # name want(allow|block) cmd...
  local name=$1 want=$2; shift 2
  if "$@"; then got=allow; else got=block; fi
  if [ "$got" = "$want" ]; then echo "PASS  $name ($want)"; else echo "FAIL  $name: wanted $want got $got"; fails=$((fails+1)); fi
}
suite() {
  expect "ws -> public 93.184.216.34:80" allow tcp $WS 93.184.216.34 80
  expect "ws -> DNS 1.1.1.1 udp/53" allow udp $WS 1.1.1.1
  expect "ws -> metadata 169.254.169.254:80" block tcp $WS 169.254.169.254 80
  expect "ws -> private 10.0.0.1:80" block tcp $WS 10.0.0.1 80
  expect "ws -> private 192.168.9.9:80" block tcp $WS 192.168.9.9 80
  expect "ws -> own gateway/host 172.31.0.1:8080" block tcp $WS 172.31.0.1 8080
  expect "ws -> compose gateway 172.30.0.1:8080" block tcp $WS 172.30.0.1 8080
  expect "ws -> compose container 172.30.0.2:80" block tcp $WS 172.30.0.2 80
  expect "ws -> host via inet-side addr 203.0.113.1:8080" block tcp $WS 203.0.113.1 8080
  expect "compose -> public 93.184.216.34:80" allow tcp $CMP 93.184.216.34 80
  expect "compose -> host gateway 172.30.0.1:8080" allow tcp $CMP 172.30.0.1 8080
  expect "compose -> metadata (not workspace: unaffected)" allow tcp $CMP 169.254.169.254 80
  expect "host(gw src) -> workspace 172.31.0.2:80  (API->agent)" allow tcp 0 172.31.0.2 80
  expect "host -> compose container 172.30.0.2:80 (docker-proxy->postgres)" allow tcp 0 172.30.0.2 80
  expect "compose container -> workspace 172.31.0.2:80 (not wsp source)" allow tcp $CMP 172.31.0.2 80
}
echo "== BEFORE lockdown (sanity: reachability of the sim; blocked-expectations are SUPPOSED to fail here)"; suite 2>&1 | grep -E "FAIL|PASS" | sed "s/^/   pre: /" | head -20; fails=0
for t in 1; do :; done
echo "== apply"; IPTABLES=iptables IP6TABLES=ip6tables bash "$SCRIPT"; echo "apply rc=$?"
echo "== idempotent re-apply"; bash "$SCRIPT"; echo rc=$?
iptables -S | grep -c RFY
echo "== SUITE"; suite
echo "== conntrack replies: host-initiated to ws works (above); ws-initiated to host blocked (above)"
echo "== remove"; bash "$SCRIPT" --remove; iptables -S | grep -c RFY || true
expect "after remove: ws -> metadata reachable again" allow tcp $WS 169.254.169.254 80
echo "FAILS=$fails"
kill $WS $CMP $INET 2>/dev/null; kill $(jobs -p) 2>/dev/null
exit $fails
