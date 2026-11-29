#!/usr/bin/env bash
# Proof (spec #64): the repo Caddyfile in front of a tiny echo server.
#  1. A peer that is NOT in Cloudflare's ranges (here: this machine, 127.0.0.1) cannot spoof the client IP: whatever it
#     sends in CF-Connecting-IP / X-Forwarded-For / X-Real-Client-IP, the API-facing X-Real-Client-IP is its socket address.
#  2. The mechanism does honour CF-Connecting-IP from a trusted peer (same Caddyfile, trust list swapped for 127.0.0.0/8).
# usage: infra/check-client-ip.sh [echo-port] [listen-port]   (needs docker and bun; uses --network host)
set -uo pipefail
ECHO=${1:-39001}; LISTEN=${2:-39002}; LISTEN2=$((LISTEN+1))
HERE=$(cd "$(dirname "$0")" && pwd); TMP=$(mktemp -d); N1=rfy-ipcheck-a-$$; N2=rfy-ipcheck-b-$$; ECHO_PID=
trap 'docker rm -f $N1 $N2 >/dev/null 2>&1 || true; [[ -n "$ECHO_PID" ]] && kill "$ECHO_PID" 2>/dev/null; rm -rf "$TMP"' EXIT
bun -e "Bun.serve({hostname:'127.0.0.1',port:$ECHO,fetch:r=>new Response(r.headers.get('x-real-client-ip')??'(none)')})" & ECHO_PID=$!
mk() { # <dir> <trust-file-content>
  mkdir -p "$1"
  sed -e "0,/^{\$/s//{\n  admin off/" -e "s/127.0.0.1:3000/127.0.0.1:$ECHO/g" -e "s/127.0.0.1:3001/127.0.0.1:$ECHO/g" "$HERE/Caddyfile" > "$1/Caddyfile"
  if [[ -n "$2" ]]; then printf 'trusted_proxies static %s\n' "$2" > "$1/cloudflare-ips.caddy"; else cp "$HERE/cloudflare-ips.caddy" "$1/"; fi
}
mk "$TMP/real" ""; mk "$TMP/trusting" "127.0.0.0/8"
run() { docker run -d --name "$1" --network host -e SITE_ADDRESS=":$3" -v "$TMP/$2/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$TMP/$2/cloudflare-ips.caddy:/etc/caddy/cloudflare-ips.caddy:ro" caddy:2.11.9-alpine >/dev/null; }
run $N1 real $LISTEN; run $N2 trusting $LISTEN2
for p in $LISTEN $LISTEN2; do for i in $(seq 40); do curl -s -o /dev/null "http://127.0.0.1:$p/api/x" && break; sleep 0.25; done; done
fail=0
seen() { curl -s "http://127.0.0.1:$1/api/x" "${@:2}"; }
a=$(seen $LISTEN -H 'CF-Connecting-IP: 1.2.3.4' -H 'X-Forwarded-For: 5.6.7.8' -H 'X-Real-Client-IP: 9.9.9.9')
echo "untrusted peer, spoofed headers      -> API sees: $a   (want 127.0.0.1)"
[[ "$a" == "127.0.0.1" ]] || { echo "FAIL: a non-Cloudflare peer spoofed its IP"; fail=1; }
b=$(seen $LISTEN -H 'X-Real-Client-IP: 9.9.9.9')
echo "untrusted peer, only X-Real-Client-IP -> API sees: $b   (want 127.0.0.1)"
[[ "$b" == "127.0.0.1" ]] || { echo "FAIL: inbound X-Real-Client-IP not replaced"; fail=1; }
c=$(seen $LISTEN2 -H 'CF-Connecting-IP: 1.2.3.4' -H 'X-Real-Client-IP: 9.9.9.9')
echo "trusted peer, CF-Connecting-IP       -> API sees: $c   (want 1.2.3.4)"
[[ "$c" == "1.2.3.4" ]] || { echo "FAIL: trusted peer's CF-Connecting-IP not used"; fail=1; }
[[ $fail == 0 ]] && echo OK; exit $fail
