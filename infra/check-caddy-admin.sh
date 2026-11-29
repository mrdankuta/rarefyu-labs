#!/usr/bin/env bash
# Proof (spec #70/#74): the repo Caddyfile in front of a REAL local API (and stub web/api upstreams).
#  1. no-store: /admin, /admin/__data.json, /sign-in, /api/dash/*, /api/admin/*, /api/auth/*, /api/teach/* answer
#     Cache-Control: no-store (+ Pragma, CDN-Cache-Control, Cloudflare-CDN-Cache-Control) even when the UPSTREAM sends
#     "public, max-age" (Caddy replaces it, never weakens it), Set-Cookie passes through, and routes outside the admin set are untouched.
#  2. rate limit THROUGH the proxy: stock Caddy has no rate_limit module, so the limit lives in the API. A normal dashboard cadence
#     (a poll of four endpoints every few seconds) is all 200; a burst gets 429 + Retry-After (and 429s are no-store too); wrong
#     operator tokens are throttled while the right one still works; the correct admin keeps working after a stranger is throttled.
#  3. the blocked grade route (#57) and the X-Frame-Options rules (#60) are unchanged.
# usage: infra/check-caddy-admin.sh [api-port] [listen-port]   (needs docker, bun, curl; uses --network host; starts and stops its own API)
set -uo pipefail
API=${1:-29021}; L1=${2:-29022}; L2=$((L1+1)); WEB=$((L1+2)); SAPI=$((L1+3)); SWEB=$((L1+4))
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/.." && pwd); TMP=$(mktemp -d)
N1=rfy-adm-a-$$; N2=rfy-adm-b-$$; PIDS=()
trap 'docker rm -f $N1 $N2 >/dev/null 2>&1 || true; for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done; rm -rf "$TMP"' EXIT
TOKEN=check-admin-token-0123456789abcdef
mk() { # <dir> <api-port> <web-port>
  mkdir -p "$1"; sed -e "s/127.0.0.1:3000/127.0.0.1:$2/g" -e "s/127.0.0.1:3001/127.0.0.1:$3/g" "$HERE/Caddyfile" > "$1/Caddyfile"
  cp "$HERE/cloudflare-ips.caddy" "$HERE"/preview-origin.d "$1/" 2>/dev/null; mkdir -p "$1/preview-origin.d"
}
run() { docker run -d --name "$1" --network host -e SITE_ADDRESS=":$3" -v "$2/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$2/cloudflare-ips.caddy:/etc/caddy/cloudflare-ips.caddy:ro" -v "$2/preview-origin.d:/etc/caddy/preview-origin.d:ro" caddy:2.11.9-alpine >/dev/null; }
wait_http() { for i in $(seq 80); do curl -s -o /dev/null "$1" && return 0; sleep 0.25; done; return 1; }
fail=0; bad() { echo "FAIL: $*"; fail=1; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
hdr() { curl -s -D- -o /dev/null "${@:2}" | tr -d '\r' | grep -i "^$1:" | head -1 | cut -d: -f2- | sed 's/^ //'; }
hdrs() { curl -s -D- -o /dev/null "$@" | tr -d '\r'; }

# --- real API (NODE_ENV=test: its header stand-ins for a signed-in session; no database needed) ---
mkdir -p "$TMP/data"
( cd "$ROOT/apps/api" && NODE_ENV=test ENFORCE_OWNERSHIP=0 DRIVER=local API_PORT=$API API_HOST=127.0.0.1 DATA_DIR="$TMP/data" SNAPSHOT_DIR="$TMP/snap" \
  PREVIEW_SECRET=check-secret-not-for-prod ADMIN_TOKEN=$TOKEN exec bun src/index.ts >"$TMP/api.log" 2>&1 ) & PIDS+=($!)
# stub upstreams that answer EVERYTHING with hostile cache headers + a cookie, and echo the path they saw
stub() { bun -e "Bun.serve({hostname:'127.0.0.1',port:$1,fetch:r=>new Response('stub '+new URL(r.url).pathname,{headers:{'cache-control':'public, max-age=3600','cdn-cache-control':'max-age=999','expires':'Wed, 01 Jan 2031 00:00:00 GMT','set-cookie':'sid=abc; Path=/; HttpOnly'}})})" & PIDS+=($!); }
stub $SAPI; stub $SWEB
bun -e "Bun.serve({hostname:'127.0.0.1',port:$WEB,fetch:()=>new Response('web',{headers:{'cache-control':'public, max-age=60'}})})" & PIDS+=($!)
mk "$TMP/real" $API $WEB; mk "$TMP/stub" $SAPI $SWEB
run $N1 "$TMP/real" $L1; run $N2 "$TMP/stub" $L2
wait_http "http://127.0.0.1:$API/healthz" || { tail -5 "$TMP/api.log"; bad "api did not start"; }
wait_http "http://127.0.0.1:$L1/healthz" || { docker logs $N1 2>&1 | tail -5; bad "caddy (real api) did not start"; }
wait_http "http://127.0.0.1:$L2/x" || { docker logs $N2 2>&1 | tail -5; bad "caddy (stub) did not start"; }
S=http://127.0.0.1:$L2; R=http://127.0.0.1:$L1
ADMIN=(-H 'x-test-user: adm1' -H 'x-test-role: admin')

# --- 1. no-store, never weakened, cookies pass ---
echo "== no-store on the admin surfaces (stub upstream sends 'public, max-age=3600')"
for p in /admin /admin/ /admin/__data.json "/admin/__data.json?x-sveltekit-invalidated=01" /ADMIN /sign-in /api/dash/me /api/dash/anything /api/admin/seats /api/admin/workspaces /api/auth/get-session /api/auth/sign-in/email /api/teach/presence; do
  h=$(hdrs "$S$p")
  cc=$(grep -i '^cache-control:' <<<"$h" | cut -d: -f2- | tr -d ' ' | tr '[:upper:]' '[:lower:]')
  n=$(grep -ic '^cache-control:' <<<"$h")
  [[ "$cc" == "no-store" && "$n" == 1 ]] || bad "$p: Cache-Control is '$cc' ($n header lines), want exactly no-store"
  grep -qi '^pragma: no-cache' <<<"$h" || bad "$p: Pragma: no-cache missing"
  grep -qi '^cdn-cache-control: no-store$' <<<"$h" || bad "$p: CDN-Cache-Control not no-store"
  grep -qi '^cloudflare-cdn-cache-control: no-store$' <<<"$h" || bad "$p: Cloudflare-CDN-Cache-Control missing"
  grep -qi '^set-cookie: sid=abc' <<<"$h" || bad "$p: Set-Cookie was dropped by the proxy"
  echo "  $p -> cache-control: $cc"
done
# odd spellings that can still reach the same SvelteKit/API handler (case, slashes, dot segments, percent-encoding, encoded slash):
# EVERY one must answer exactly one no-store, whatever the upstream sent (a path the matcher misses is a cacheable admin response)
for p in //admin ///admin /admin// /./admin /admin/../admin /Admin /%61dmin /%41dmin /admin%2f__data.json /admin/x/__data.json /api//dash/me /api/./dash/me /api/%64ash/me /api/dash%2fme /API/DASH/me /api/%61uth/get-session /api/auth//get-session /api/%74each/x /Sign-In; do
  h=$(hdrs --path-as-is "$S$p"); st=$(head -1 <<<"$h" | awk '{print $2}'); seen=$(curl -s --path-as-is "$S$p")
  n=$(grep -ic '^cache-control:' <<<"$h"); cc=$(grep -i '^cache-control:' <<<"$h" | cut -d: -f2- | tr -d ' ')
  [[ "$cc" == "no-store" && "$n" == 1 ]] || bad "$p reached the upstream as '$seen' with Cache-Control '$cc' ($n lines), want exactly no-store"
  grep -qi '^cdn-cache-control: no-store$' <<<"$h" || bad "$p: CDN-Cache-Control not no-store"
  echo "  $p -> HTTP $st ($seen) no-store"
done
echo "== routes outside the admin set are not touched"
cc=$(hdr cache-control "$S/api/config"); [[ "$cc" == "public, max-age=3600" ]] || bad "/api/config Cache-Control was rewritten to '$cc'"
cc=$(hdr cache-control "$S/_app/immutable/x.js"); [[ "$cc" == "public, max-age=3600" ]] || bad "/_app asset Cache-Control was rewritten to '$cc'"
grep -qi '^pragma:' <<<"$(hdrs "$S/api/config")" && bad "Pragma leaked onto /api/config"

echo "== real API through the proxy: no-store, 401 without a session, token path"
[[ $(code "$R/api/dash/me") == 401 ]] || bad "/api/dash/me without a session is not 401"
cc=$(hdr cache-control "$R/api/dash/me"); [[ "$cc" == "no-store" ]] || bad "real /api/dash/me Cache-Control '$cc'"
[[ $(code "${ADMIN[@]}" "$R/api/dash/me") == 200 ]] || bad "admin session stand-in did not get 200"
cc=$(hdr cache-control "${ADMIN[@]}" "$R/api/dash/me"); [[ "$cc" == "no-store" ]] || bad "admin 200 /api/dash/me Cache-Control '$cc'"
[[ $(code "$R/api/admin/seats") == 401 ]] || bad "/api/admin/seats without a token is not 401"
[[ $(code -H "authorization: Bearer $TOKEN" "$R/api/admin/seats") == 200 ]] || bad "/api/admin/seats with the token is not 200"
cc=$(hdr cache-control -H "authorization: Bearer $TOKEN" "$R/api/admin/seats"); [[ "$cc" == "no-store" ]] || bad "real /api/admin/seats Cache-Control '$cc'"
cc=$(hdr cache-control "$R/api/auth/get-session"); [[ "$cc" == "no-store" ]] || bad "real /api/auth/get-session Cache-Control '$cc'"
cc=$(hdr cache-control "$R/admin/__data.json"); [[ "$cc" == "no-store" ]] || bad "web stub /admin/__data.json Cache-Control '$cc' (upstream said public, max-age=60)"
echo "  ok"

# --- 3. existing routes unaffected ---
echo "== grade route stays blocked, framing rules unchanged"
r=$(code -X POST "$R/api/playgrounds/abc/grade"); [[ $r == 503 ]] || bad "grade route -> $r, want 503"
[[ "$(hdr x-frame-options "$R/")" == DENY ]] || bad "shell X-Frame-Options not DENY"
[[ $(code "$R/healthz") == 200 ]] || bad "/healthz not 200"

# --- 2. rate limit through the proxy ---
echo "== normal dashboard cadence: a poll of 4 endpoints every 2 s for 10 polls (40 requests) -> all 200"
bad_codes=0
for i in $(seq 10); do
  for p in me me me me; do c=$(code "${ADMIN[@]}" "$R/api/dash/$p"); [[ $c == 200 ]] || { bad_codes=$((bad_codes+1)); echo "  poll $i: $p -> $c"; }; done
  sleep 2
done
[[ $bad_codes == 0 ]] || bad "$bad_codes normal-cadence requests were refused"
echo "== script cadence on the token route: 30 requests -> all 200"
n=0; for i in $(seq 30); do [[ $(code -H "authorization: Bearer $TOKEN" "$R/api/admin/seats") == 200 ]] && n=$((n+1)); done
[[ $n == 30 ]] || bad "token route throttled at a normal cadence ($n/30 ok)"

echo "== wrong operator tokens are strict (and do not lock out the right one)"
w=0; for i in $(seq 40); do [[ $(code -H "authorization: Bearer wrong-$i" "$R/api/admin/seats") == 429 ]] && w=$((w+1)); done
[[ $w -gt 0 ]] || bad "40 wrong tokens never got a 429"
[[ $(code -H "authorization: Bearer $TOKEN" "$R/api/admin/seats") == 200 ]] || bad "the right token was locked out by wrong guesses"
echo "  wrong tokens: $w/40 throttled"

echo "== a stranger probing /api/dash is throttled, the signed-in admin still works"
w=0; for i in $(seq 60); do [[ $(code "$R/api/dash/me") == 429 ]] && w=$((w+1)); done
[[ $w -gt 0 ]] || bad "60 anonymous probes never got a 429"
[[ $(code "${ADMIN[@]}" "$R/api/dash/me") == 200 ]] || bad "admin locked out by a stranger's probing"
echo "  anonymous probes: $w/60 throttled"

echo "== burst by one admin account: 400 requests, 20 at a time"
seq 400 | xargs -P 20 -I{} curl -s -o /dev/null -w '%{http_code}\n' "${ADMIN[@]}" "$R/api/dash/me" > "$TMP/burst.txt"
ok=$(grep -c '^200$' "$TMP/burst.txt"); lim=$(grep -c '^429$' "$TMP/burst.txt"); other=$(grep -vc -e '^200$' -e '^429$' "$TMP/burst.txt")
echo "  200: $ok  429: $lim  other: $other"
[[ $lim -gt 0 ]] || bad "a burst of 400 never got a 429"; [[ $other == 0 ]] || bad "unexpected status codes in the burst"
h=$(hdrs "${ADMIN[@]}" "$R/api/dash/me")
head -1 <<<"$h" | grep -q ' 429' || bad "bucket not empty right after the burst: $(head -1 <<<"$h")"
ra=$(grep -i '^retry-after:' <<<"$h" | cut -d: -f2 | tr -d ' ')
[[ "$ra" =~ ^[1-9][0-9]*$ ]] || bad "429 without a numeric Retry-After ('$ra')"
[[ "$(grep -i '^cache-control:' <<<"$h" | cut -d: -f2 | tr -d ' ')" == no-store ]] || bad "429 is cacheable"
echo "  429 with Retry-After: ${ra}s, no-store"
[[ $fail == 0 ]] && echo "OK"; exit $fail
