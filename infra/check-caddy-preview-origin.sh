#!/usr/bin/env bash
# Proof (spec #56/#66): the repo Caddyfile + infra/preview-origin.caddy.example in front of a real local API.
#  0. With no preview-origin.d/*.caddy the Caddyfile still boots and serves the lab (the default, mode off).
#  1. Lab host: /preview/* is 404, lab routes work. Preview host: serves ONLY the workspace's /preview/<token>/, with the
#     origin-mode headers (CSP frame-ancestors = lab, no sandbox, no X-Frame-Options, no lab Permissions-Policy), and
#     every lab route (/api, /ws, /lab, /, /healthz) is 404; a token under another workspace's host label is 404.
#  2. Real client IP on the preview host: a non-Cloudflare peer cannot spoof it (same rule as the lab block, #64).
# usage: infra/check-caddy-preview-origin.sh [api-port] [listen-port]   (needs docker, bun, curl; uses --network host; starts and stops its own API)
set -uo pipefail
API=${1:-39011}; LISTEN=${2:-39012}; WEB=$((LISTEN+4)); APP=$((LISTEN+1)); ECHO=$((LISTEN+2)); L2=$((LISTEN+3))
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/.." && pwd); TMP=$(mktemp -d)
N0=rfy-pvo-a-$$; N1=rfy-pvo-b-$$; N2=rfy-pvo-c-$$; PIDS=()
trap 'docker rm -f $N0 $N1 $N2 >/dev/null 2>&1 || true; for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done; rm -rf "$TMP"' EXIT
LAB_HOST=lab.localtest.me:$LISTEN; PV_ADDR="http://*.preview.localtest.me:$LISTEN"
mk() { # <dir> <api-port> <with-preview-block 0|1>  -> Caddyfile + trust list + preview-origin.d in <dir>
  mkdir -p "$1/preview-origin.d"
  sed -e "0,/^{\$/s//{\n  admin off/" -e "s/127.0.0.1:3000/127.0.0.1:$2/g" -e "s/127.0.0.1:3001/127.0.0.1:$WEB/g" "$HERE/Caddyfile" > "$1/Caddyfile"
  cp "$HERE/cloudflare-ips.caddy" "$1/"
  [[ "$3" == 1 ]] && sed -e "s/127.0.0.1:3000/127.0.0.1:$2/g" "$HERE/preview-origin.caddy.example" > "$1/preview-origin.d/preview.caddy"
  return 0
}
run() { # <name> <dir> <listen>
  docker run -d --name "$1" --network host -e SITE_ADDRESS=":$3" -e PREVIEW_SITE_ADDRESS="$PV_ADDR" -e PREVIEW_TLS=internal \
    -v "$2/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$2/cloudflare-ips.caddy:/etc/caddy/cloudflare-ips.caddy:ro" -v "$2/preview-origin.d:/etc/caddy/preview-origin.d:ro" caddy:2.11.9-alpine >/dev/null
}
wait_http() { for i in $(seq 60); do curl -s -o /dev/null "$1" && return 0; sleep 0.25; done; return 1; }
fail=0; bad() { echo "FAIL: $*"; fail=1; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
hdr() { curl -s -D- -o /dev/null "${@:2}" | tr -d '\r' | grep -i "^$1:" | head -1 | tr '[:upper:]' '[:lower:]'; }

# --- 0. default: no preview block ---
bun -e "Bun.serve({hostname:'127.0.0.1',port:$WEB,fetch:()=>new Response('web')})" & PIDS+=($!)
mk "$TMP/off" $API 0; run $N0 "$TMP/off" $LISTEN
wait_http "http://127.0.0.1:$LISTEN/" || { docker logs $N0 2>&1 | tail -5; bad "default Caddyfile (no preview block) does not boot"; }
[[ $(code "http://127.0.0.1:$LISTEN/") == 200 ]] && echo "default (no preview-origin.d file): lab shell served" || bad "default config broken"
docker rm -f $N0 >/dev/null

# --- 1. preview block in front of a real API ---
mkdir -p "$TMP/data"
( cd "$ROOT/apps/api" && ENFORCE_OWNERSHIP=0 MAX_WORKSPACES_PER_IP=20 DRIVER=local API_PORT=$API API_HOST=127.0.0.1 DATA_DIR="$TMP/data" SNAPSHOT_DIR="$TMP/snap" PREVIEW_SECRET=check-secret-not-for-prod \
  PREVIEW_ORIGIN_TEMPLATE="http://p-{label}.preview.localtest.me:$LISTEN" PUBLIC_ORIGINS="http://lab.localtest.me:$LISTEN" exec bun src/index.ts >"$TMP/api.log" 2>&1 ) & PIDS+=($!)
bun -e "Bun.serve({hostname:'127.0.0.1',port:$APP,fetch:()=>new Response('<!doctype html><html><head></head><body>student app</body></html>',{headers:{'content-type':'text/html'}})})" >/dev/null 2>&1 & PIDS+=($!)
mk "$TMP/on" $API 1; run $N1 "$TMP/on" $LISTEN
wait_http "http://127.0.0.1:$API/healthz" || { tail -5 "$TMP/api.log"; bad "api did not start"; }
wait_http "http://127.0.0.1:$LISTEN/healthz" -H "Host: $LAB_HOST" || { docker logs $N1 2>&1 | tail -5; bad "caddy with the preview block did not start"; }
lab() { curl -s "$@" -H "Host: $LAB_HOST"; }
mkws() { curl -s -X POST "http://127.0.0.1:$LISTEN/api/playgrounds" -H "Host: $LAB_HOST" -H 'content-type: application/json' -H "x-session-key: $1" -d '{}'; }
idof() { sed -n 's/.*"id":"\([^"]*\)".*/\1/p'; }
A=$(mkws pvo-a | idof); B=$(mkws pvo-b | idof)
[[ -n "$A" && -n "$B" ]] || bad "could not create workspaces: $(mkws pvo-a)"
JA=$(lab "http://127.0.0.1:$LISTEN/api/playgrounds/$A/preview?port=$APP" -H 'x-session-key: pvo-a'); JB=$(lab "http://127.0.0.1:$LISTEN/api/playgrounds/$B/preview?port=$APP" -H 'x-session-key: pvo-b')
URL_A=$(echo "$JA" | sed -n 's/.*"url":"\([^"]*\)".*/\1/p'); URL_B=$(echo "$JB" | sed -n 's/.*"url":"\([^"]*\)".*/\1/p')
echo "workspace A preview url: ${URL_A:0:70}..."
[[ "$URL_A" == http://p-*.preview.localtest.me:$LISTEN/preview/* ]] || bad "the api did not hand out a preview-host url: $JA"
HOST_A=$(echo "$URL_A" | sed -e 's#^http://##' -e 's#/.*##'); PATH_A=/${URL_A#*://*/}; HOST_B=$(echo "$URL_B" | sed -e 's#^http://##' -e 's#/.*##'); PATH_B=/${URL_B#*://*/}
[[ "$HOST_A" != "$HOST_B" ]] || bad "two workspaces share a preview origin"
pv() { curl -s "$@"; }
r=$(code "http://127.0.0.1:$LISTEN$PATH_A" -H "Host: $LAB_HOST");           echo "lab host    /preview/<token>/            -> $r (want 404)"; [[ $r == 404 ]] || bad "lab host served a preview"
r=$(code "http://127.0.0.1:$LISTEN$PATH_A" -H "Host: $HOST_A");             echo "preview host /preview/<token>/ (own label) -> $r (want 200)"; [[ $r == 200 ]] || bad "preview host did not serve its workspace"
body=$(pv "http://127.0.0.1:$LISTEN$PATH_A" -H "Host: $HOST_A"); [[ "$body" == *"student app"* && "$body" == *rfy:reload* ]] || bad "preview body/hook wrong"
[[ "$body" != *"defineProperty(window"* ]] || bad "storage stand-in injected in origin mode"
csp=$(hdr content-security-policy "http://127.0.0.1:$LISTEN$PATH_A" -H "Host: $HOST_A"); echo "csp: $csp"
[[ "$csp" == *"frame-ancestors http://lab.localtest.me:$LISTEN"* && "$csp" != *sandbox* ]] || bad "preview CSP wrong"
[[ -z "$(hdr x-frame-options "http://127.0.0.1:$LISTEN$PATH_A" -H "Host: $HOST_A")" ]] || bad "preview host sends X-Frame-Options (would block the lab frame)"
[[ -z "$(hdr permissions-policy "http://127.0.0.1:$LISTEN$PATH_A" -H "Host: $HOST_A")" ]] || bad "preview host carries the lab Permissions-Policy"
[[ "$(hdr x-content-type-options "http://127.0.0.1:$LISTEN$PATH_A" -H "Host: $HOST_A")" == "x-content-type-options: nosniff" ]] || bad "nosniff missing"
r=$(code "http://127.0.0.1:$LISTEN$PATH_B" -H "Host: $HOST_A");             echo "workspace B's token on A's host       -> $r (want 404)"; [[ $r == 404 ]] || bad "foreign token served"
r=$(code "http://127.0.0.1:$LISTEN/preview/garbage/" -H "Host: $HOST_A");   echo "unsigned token                         -> $r (want 404)"; [[ $r == 404 ]] || bad "unsigned token not 404"
for p in / /healthz /api/config /api/playgrounds /ws/terminal?session=$A /lab/$A /admin /api/admin/seats /preview; do
  r=$(code "http://127.0.0.1:$LISTEN$p" -H "Host: $HOST_A"); [[ $r == 404 ]] || bad "lab route $p on the preview host -> $r"
done
r=$(code -X POST "http://127.0.0.1:$LISTEN/api/playgrounds" -H "Host: $HOST_A" -H "x-session-key: pvo-a"); [[ $r == 404 ]] || bad "POST /api/playgrounds on the preview host -> $r"
echo "lab routes on the preview host         -> all 404"
r=$(code "http://127.0.0.1:$LISTEN/api/config" -H "Host: $LAB_HOST"); [[ $r == 200 ]] || bad "lab /api/config -> $r"
r=$(code "http://127.0.0.1:$LISTEN/api/config" -H "Host: $LAB_HOST" -H "Origin: http://$HOST_A"); echo "lab /api/config with the preview Origin -> $r (want 403)"; [[ $r == 403 ]] || bad "preview origin not refused on a lab route"
docker rm -f $N1 >/dev/null

# --- 2. client IP on the preview host ---
bun -e "Bun.serve({hostname:'127.0.0.1',port:$ECHO,fetch:r=>new Response(r.headers.get('x-real-client-ip')??'(none)')})" & PIDS+=($!)
mk "$TMP/ip" $ECHO 1; 
PV_ADDR="http://*.preview.localtest.me:$L2" run $N2 "$TMP/ip" $L2
wait_http "http://127.0.0.1:$L2/preview/x/" -H "Host: p-x.preview.localtest.me:$L2"
ip=$(curl -s "http://127.0.0.1:$L2/preview/x/" -H "Host: p-x.preview.localtest.me:$L2" -H 'CF-Connecting-IP: 1.2.3.4' -H 'X-Forwarded-For: 5.6.7.8' -H 'X-Real-Client-IP: 9.9.9.9')
echo "preview host, untrusted peer, spoofed headers -> api sees: $ip (want 127.0.0.1)"; [[ "$ip" == 127.0.0.1 ]] || bad "client IP spoofable on the preview host"
[[ $fail == 0 ]] && echo OK; exit $fail
