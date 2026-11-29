#!/usr/bin/env bash
# Regression check (spec #56/#60): with the repo Caddyfile in front, the lab shell is never framable but /preview/* is
# (the API's X-Frame-Options: SAMEORIGIN + CSP sandbox/frame-ancestors reach the browser unchanged).
# usage: infra/check-caddy-preview.sh <api-port> <web-port> <listen-port>   (a local stack must be running; needs docker)
set -uo pipefail
API=${1:?api port}; WEB=${2:?web port}; LISTEN=${3:?listen port}
HERE=$(cd "$(dirname "$0")" && pwd); TMP=$(mktemp -d); NAME=rfy-caddy-check-$$
trap '[[ -n "${DEBUG:-}" ]] && docker logs $NAME 2>&1 | tail -5; docker rm -f $NAME >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
{ sed -e "0,/^{\$/s//{\n  admin off/" -e "s/127.0.0.1:3000/127.0.0.1:$API/g" -e "s/127.0.0.1:3001/127.0.0.1:$WEB/g" "$HERE/Caddyfile"; } > "$TMP/Caddyfile"; cp "$HERE/cloudflare-ips.caddy" "$TMP/"
docker run -d --name $NAME --network host -e SITE_ADDRESS=":$LISTEN" -v "$TMP/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$TMP/cloudflare-ips.caddy:/etc/caddy/cloudflare-ips.caddy:ro" caddy:2.11.9-alpine >/dev/null
for i in $(seq 40); do curl -s -o /dev/null "http://127.0.0.1:$LISTEN/healthz" && break; sleep 0.25; done
fail=0
hdr() { curl -s -D- -o /dev/null "$1" | tr -d '\r' | grep -i "^$2:" | tr '[:upper:]' '[:lower:]' | head -1; }
shell=$(hdr "http://127.0.0.1:$LISTEN/" x-frame-options)
prev=$(hdr "http://127.0.0.1:$LISTEN/preview/not-a-token/" x-frame-options)
csp=$(hdr "http://127.0.0.1:$LISTEN/preview/not-a-token/" content-security-policy)
echo "shell:   $shell"; echo "preview: $prev"; echo "         $csp"
[[ "$shell" == "x-frame-options: deny" ]] || { echo "FAIL: the lab shell must be X-Frame-Options: DENY"; fail=1; }
[[ "$prev" == "x-frame-options: sameorigin" ]] || { echo "FAIL: /preview/* must be X-Frame-Options: SAMEORIGIN (not overridden by Caddy)"; fail=1; }
[[ "$csp" == *"frame-ancestors 'self'"* && "$csp" == *sandbox* ]] || { echo "FAIL: preview CSP missing"; fail=1; }
[[ $fail == 0 ]] && echo "OK"; exit $fail
