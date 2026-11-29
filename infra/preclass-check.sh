#!/usr/bin/env bash
# Pre-class checklist for the single VPS (spec #56 / #68). Run ON the VPS as root, from the repo (/opt/rarefyu-labs).
# READ-ONLY: changes nothing (--probe creates one short-lived throwaway container + network and removes them).
# Never prints secrets: tokens are reported by length only; seat keys are never read.
#
#   sudo infra/preclass-check.sh [--probe] [--no-http] [--quiet]
#     --probe    run the LIVE egress probe from a throwaway container on an rfyws-named bridge
#     --no-http  skip the curl checks against Caddy
#   exit 0 = no FAIL (WARNs allowed), exit 1 = at least one FAIL, exit 2 = bad usage
#
# Each line: PASS|FAIL|WARN|INFO <id> message  [fix: hint]. Source of truth: docs/labs-platform/{vps-deploy-notes,
# capacity,class-deploy}.md and infra/RUNBOOK.md. Missing optional tools give a WARN, never a crash.
#
# Environment overrides (defaults are the real commands; the test suite points them at stubs):
#   REPO_DIR ENV_FILE COMPOSE_CMD DOCKER_CMD IPTABLES_CMD SS_CMD IP_CMD CURL_CMD SYSTEMCTL_CMD UFW_CMD JQ_CMD
#   DF_CMD STAT_CMD NPROC_CMD MEMINFO DAEMON_JSON DOCKER_ROOT BASE_URL PUBLIC_IP
set -u
unset CDPATH

REPO_DIR="${REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
ENV_FILE="${ENV_FILE:-$REPO_DIR/.env}"
DOCKER="${DOCKER_CMD:-docker}"
COMPOSE="${COMPOSE_CMD:-$DOCKER compose --env-file $ENV_FILE -f $REPO_DIR/infra/compose.yaml}"
IPT="${IPTABLES_CMD:-iptables}"
SS="${SS_CMD:-ss}"
IPC="${IP_CMD:-ip}"
CURL="${CURL_CMD:-curl}"
SYSCTL="${SYSTEMCTL_CMD:-systemctl}"
UFW="${UFW_CMD:-ufw}"
JQ="${JQ_CMD:-jq}"
DF="${DF_CMD:-df}"
STAT="${STAT_CMD:-stat}"
NPROC="${NPROC_CMD:-nproc}"
MEMINFO="${MEMINFO:-/proc/meminfo}"
DAEMON_JSON="${DAEMON_JSON:-/etc/docker/daemon.json}"
DOCKER_ROOT="${DOCKER_ROOT:-/var/lib/docker}"

PROBE=0; HTTP=1; QUIET=0
for a in "$@"; do case "$a" in
  --probe) PROBE=1 ;; --no-http) HTTP=0 ;; --quiet) QUIET=1 ;;
  -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
  *) echo "usage: $0 [--probe] [--no-http] [--quiet]" >&2; exit 2 ;;
esac; done

NPASS=0; NFAIL=0; NWARN=0
say() { # level id msg [fix]
  case "$1" in PASS) NPASS=$((NPASS+1)) ;; FAIL) NFAIL=$((NFAIL+1)) ;; WARN) NWARN=$((NWARN+1)) ;; esac
  [ "$QUIET" = 1 ] && [ "$1" = PASS -o "$1" = INFO ] && return 0
  if [ -n "${4:-}" ] && [ "$1" != PASS ] && [ "$1" != INFO ]; then printf '%-4s %-14s %s\n       fix: %s\n' "$1" "$2" "$3" "$4"
  else printf '%-4s %-14s %s\n' "$1" "$2" "$3"; fi
}
have() { command -v "${1%% *}" >/dev/null 2>&1; }
section() { [ "$QUIET" = 1 ] || printf '\n== %s ==\n' "$1"; }

# ---- .env access (parsed, never sourced; inline " # comment" stripped; quotes removed) --------------------------
envval() { # KEY [default]
  local line v
  line=$(grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -n1) || true
  if [ -z "$line" ]; then printf '%s' "${2:-}"; return; fi
  v=${line#*=}
  case "$v" in \"*) v=${v#\"}; v=${v%%\"*} ;; \'*) v=${v#\'}; v=${v%%\'*} ;; *) v=${v%% #*}; v=${v%"${v##*[![:space:]]}"} ;; esac
  printf '%s' "$v"
}
# to MB: 512m 2g 1.5g 2048 (bytes) 1024k
to_mb() {
  local v=${1,,}
  awk -v v="$v" 'BEGIN{ n=v+0; u=v; sub(/^[0-9.]+/,"",u);
    if(u=="g"||u=="gb")m=n*1024; else if(u=="m"||u=="mb")m=n; else if(u=="k"||u=="kb")m=n/1024; else m=n/1048576; printf "%d", m }'
}
num() { case "${1:-}" in ''|*[!0-9]*) echo "${2:-0}" ;; *) echo "$1" ;; esac; }

section "environment"
if [ -r "$ENV_FILE" ]; then say PASS env-file "$ENV_FILE readable"
else say FAIL env-file "$ENV_FILE missing or unreadable" "run from the repo root as root; cp .env.example .env"; fi
[ "$(id -u)" = 0 ] || say WARN root "not running as root: iptables/docker checks may be incomplete" "sudo infra/preclass-check.sh"
if have "$DOCKER"; then DOCKER_OK=1; else DOCKER_OK=0; say FAIL docker "docker not found" "install Docker: infra/provision-vps.sh"; fi

cid() { $DOCKER ps -q --filter "label=com.docker.compose.service=$1" 2>/dev/null | head -n1; }

# ---- 1. compose services -------------------------------------------------------------------------------------
section "compose services"
if [ "$DOCKER_OK" = 1 ]; then
  for s in api web caddy postgres docker-proxy; do
    st=$($DOCKER ps --filter "label=com.docker.compose.service=$s" --format '{{.Status}}' 2>/dev/null | head -n1)
    case "$st" in
      "") say FAIL "svc-$s" "$s is not running" "docker compose --env-file .env -f infra/compose.yaml up -d $s" ;;
      Up*unhealthy*) say FAIL "svc-$s" "$s is unhealthy ($st)" "docker compose -f infra/compose.yaml logs --tail 50 $s" ;;
      Up*starting*) say WARN "svc-$s" "$s still starting ($st)" "wait, then re-run" ;;
      Up*) if [ "$s" = docker-proxy ] && [[ "$st" != *healthy* ]]; then say WARN "svc-$s" "$s up but no health status ($st)" "docker compose -f infra/compose.yaml ps"; else say PASS "svc-$s" "$s: $st"; fi ;;
      *) say FAIL "svc-$s" "$s: $st" "docker compose --env-file .env -f infra/compose.yaml up -d $s" ;;
    esac
  done

  # ---- 2. docker.sock only in docker-proxy; api talks to the proxy ----
  api=$(cid api)
  if [ -n "$api" ]; then
    m=$($DOCKER inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$api" 2>/dev/null)
    if [[ "$m" == *docker.sock* ]]; then say FAIL api-no-sock "api container mounts docker.sock" "compose.yaml: api must not mount the socket (#67); docker compose up -d --build api"
    else say PASS api-no-sock "api has no docker.sock mount"; fi
    dh=$($DOCKER inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$api" 2>/dev/null | grep -E '^DOCKER_HOST=' | head -n1)
    if [[ "$dh" == DOCKER_HOST=unix:///run/docker-proxy/* ]]; then say PASS api-proxy "api DOCKER_HOST -> docker-proxy socket"
    else say FAIL api-proxy "api DOCKER_HOST is '${dh:-unset}'" "api must use DOCKER_HOST=unix:///run/docker-proxy/docker.sock (compose.yaml)"; fi
  fi
  holders=""
  for c in $($DOCKER ps -q 2>/dev/null); do
    ms=$($DOCKER inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$c" 2>/dev/null)
    if [[ "$ms" == *docker.sock* ]]; then
      svc=$($DOCKER inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$c" 2>/dev/null)
      [ "$svc" = docker-proxy ] || holders="$holders $c(${svc:-?})"
    fi
  done
  if [ -z "$holders" ]; then say PASS sock-holders "docker-proxy is the only container mounting docker.sock"
  else say FAIL sock-holders "other containers mount docker.sock:$holders" "remove the mount; only docker-proxy may hold the socket"; fi
fi

# ---- 3. listeners ----------------------------------------------------------------------------------------------
section "network exposure"
if have "$SS"; then
  tcp=$($SS -H -ltn 2>/dev/null || $SS -ltn 2>/dev/null | tail -n +2)
  api_l=$(printf '%s\n' "$tcp" | awk '{print $4}' | grep -E ':3000$' || true)
  if [ -z "$api_l" ]; then say FAIL api-listen "nothing listens on :3000" "docker compose up -d api"
  elif [ "$(printf '%s\n' "$api_l" | sort -u)" = "127.0.0.1:3000" ]; then say PASS api-listen "API listens only on 127.0.0.1:3000"
  else say FAIL api-listen "API listens on: $(printf '%s' "$api_l" | tr '\n' ' ')" "API_HOST must be 127.0.0.1 (#61); check compose.yaml and redeploy api"; fi
  bad=""; warn=""
  while read -r addr; do
    [ -n "$addr" ] || continue
    port=${addr##*:}; host=${addr%:*}
    case "$host" in 127.*|::1|"[::1]") continue ;; esac
    case "$port" in 22|80|443) ;; 3000|3001|5432|2019) bad="$bad $addr" ;; *) warn="$warn $addr" ;; esac
  done < <(printf '%s\n' "$tcp" | awk '{print $4}')
  if [ -n "$bad" ]; then say FAIL public-ports "internal service reachable on a non-loopback address:$bad" "bind to 127.0.0.1 (compose ports: 127.0.0.1:...)"
  elif [ -n "$warn" ]; then say WARN public-ports "unexpected listeners on the public side:$warn (expected 22/80/443)" "ss -ltnp; close what you do not need"
  else say PASS public-ports "TCP listeners off loopback: only 22/80/443"; fi
  udp=$($SS -H -lun 2>/dev/null | awk '{print $4}' | grep -vE '^(127\.|\[?::1\]?)' | awk -F: '{print $NF}' | sort -u | grep -vxE '443|68|123|323|546' | tr '\n' ' ')
  [ -z "${udp// }" ] || say WARN udp-ports "unexpected UDP listeners on ports: $udp" "ss -lunp"
else say WARN public-ports "ss not found, cannot list listeners" "apt install iproute2"; fi
PUBIP="${PUBLIC_IP:-$($IPC -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1)}"
if [ -n "$PUBIP" ] && have "$CURL"; then
  code=$($CURL -s -o /dev/null -m 4 -w '%{http_code}' "http://$PUBIP:3000/healthz" 2>/dev/null); code=${code:-000}
  if [ "$code" = 000 ]; then say PASS api-public "API not reachable on $PUBIP:3000"
  else say FAIL api-public "API answered HTTP $code on $PUBIP:3000" "bind to 127.0.0.1; check ufw/Hetzner firewall"; fi
else say WARN api-public "cannot determine public IP or curl missing" "re-run with PUBLIC_IP=<ip>"; fi

# ---- 4. secrets (lengths only) ---------------------------------------------------------------------------------
section "secrets (length only)"
is_placeholder() { case "${1,,}" in replace-with*|changeme*|"") return 0 ;; *) return 1 ;; esac; }
at=$(envval ADMIN_TOKEN)
if is_placeholder "$at"; then say FAIL admin-token "ADMIN_TOKEN unset or still the placeholder (length ${#at})" "ADMIN_TOKEN=\$(openssl rand -hex 32) in .env; up -d api"
elif [ "${#at}" -lt 24 ]; then say FAIL admin-token "ADMIN_TOKEN too short: length ${#at} (< 24, admin routes are disabled)" "put openssl rand -hex 32 in .env; docker compose up -d api"
else say PASS admin-token "ADMIN_TOKEN set, length ${#at}"; fi
if [ "$DOCKER_OK" = 1 ] && [ -n "$(cid api)" ]; then
  rl=$($COMPOSE exec -T api sh -c 'printf %s "$ADMIN_TOKEN" | wc -c' 2>/dev/null | tr -d '[:space:]')
  if [ -n "$rl" ] && [ "$rl" -lt 24 ] 2>/dev/null; then say FAIL admin-running "RUNNING api has an ADMIN_TOKEN of length $rl (< 24)" "update .env then docker compose up -d api"
  elif [ -n "$rl" ]; then say PASS admin-running "running api ADMIN_TOKEN length $rl"
  else say WARN admin-running "could not read the running api's token length" "docker compose exec -T api sh -c 'printf %s \"\$ADMIN_TOKEN\" | wc -c'"; fi
fi
for k in PREVIEW_SECRET BETTER_AUTH_SECRET; do
  v=$(envval "$k")
  if is_placeholder "$v"; then say FAIL "$k" "$k unset or placeholder" "openssl rand -hex 32 into .env; up -d api"
  elif [ "${#v}" -lt 16 ]; then say WARN "$k" "$k is short (length ${#v})" "use openssl rand -hex 32"
  else say PASS "$k" "$k set, length ${#v}"; fi
done
[ "$(envval POSTGRES_PASSWORD labs)" != labs ] && say PASS pg-password "POSTGRES_PASSWORD is not the default" \
  || say WARN pg-password "POSTGRES_PASSWORD is the default 'labs' (postgres is loopback-only)" "set a random value BEFORE first postgres start (changing it later needs ALTER USER)"
[ "$(envval SEATS_REQUIRED 0)" = 1 ] && say PASS seats-required "SEATS_REQUIRED=1" || say WARN seats-required "SEATS_REQUIRED is not 1: anyone can start a workspace" "set SEATS_REQUIRED=1 once codes are out"
[ "$(envval DRIVER docker-gvisor)" = docker-gvisor ] && say PASS driver "DRIVER=docker-gvisor" || say FAIL driver "DRIVER=$(envval DRIVER) (not docker-gvisor)" "never use docker/local on a server"
[ -z "$(envval GRADING_UNSAFE_LOCAL)" ] && say PASS grading-unsafe "GRADING_UNSAFE_LOCAL not set" || say FAIL grading-unsafe "GRADING_UNSAFE_LOCAL is set" "remove it from .env"

# ---- 5. grading consistency ------------------------------------------------------------------------------------
section "grading"
ge=$(envval GRADING_ENABLED 0)
repo_block=0; grep -q '@grade' "$REPO_DIR/infra/Caddyfile" 2>/dev/null && repo_block=1
if [ "$ge" = 1 ]; then
  say INFO grading "GRADING_ENABLED=1"
  rt=$($DOCKER info --format '{{json .Runtimes}}' 2>/dev/null)
  [[ "$rt" == *runsc* ]] && say PASS grading-runsc "runsc registered (sandbox runtime)" || say FAIL grading-runsc "grading on but runsc is not registered" "runsc install && systemctl restart docker"
  [ -z "$(envval GRADING_IMAGE)" ] && say PASS grading-image "GRADING_IMAGE unset (proxy allows LAB_IMAGE only)" || say FAIL grading-image "GRADING_IMAGE is set; the proxy refuses it" "unset it"
  grep -q 'rfy.sandbox' "$REPO_DIR/infra/docker-proxy/src/policy.ts" 2>/dev/null && say PASS grading-proxy "repo docker-proxy has the sandbox rules" || say FAIL grading-proxy "docker-proxy policy has no rfy.sandbox rule" "update the repo, build docker-proxy first, then api"
  if [ "$repo_block" = 1 ]; then say FAIL grading-caddy "grading on but the Caddyfile still has the @grade 503 block" "remove it; docker compose up -d --force-recreate caddy"
  else say PASS grading-caddy "no @grade block in the repo Caddyfile"; fi
else
  say PASS grading "GRADING_ENABLED=${ge:-0} (off; the safe default)"
  [ "$repo_block" = 1 ] && say PASS grading-caddy "@grade 503 block present (belt and braces)" || say WARN grading-caddy "grading is off but the Caddyfile has no @grade block" "restore the block from git (infra/Caddyfile)"
fi

# ---- 6. egress lockdown ----------------------------------------------------------------------------------------
section "egress lockdown"
if have "$IPT"; then
  all=$($IPT -S 2>&1); [ -n "$all" ] || all=""
  for ch in RFY-EGRESS RFY-INPUT; do
    if printf '%s\n' "$all" | grep -q -- "^-N $ch\$"; then say PASS "chain-$ch" "$ch chain present"
    else say FAIL "chain-$ch" "$ch chain missing" "sudo infra/egress-lockdown.sh (use the timed rollback pattern, class-deploy.md)"; fi
  done
  first=$($IPT -S DOCKER-USER 2>/dev/null | grep -- '^-A DOCKER-USER' | head -n1)
  [[ "$first" == *"-j RFY-EGRESS"* ]] && say PASS hook-docker-user "RFY-EGRESS is first in DOCKER-USER" || say FAIL hook-docker-user "first DOCKER-USER rule is not RFY-EGRESS (${first:-none})" "sudo infra/egress-lockdown.sh (re-hooks first)"
  first=$($IPT -S INPUT 2>/dev/null | grep -- '^-A INPUT' | head -n1)
  [[ "$first" == *"-j RFY-INPUT"* ]] && say PASS hook-input "RFY-INPUT is first in INPUT" || say FAIL hook-input "first INPUT rule is not RFY-INPUT (${first:-none})" "sudo infra/egress-lockdown.sh"
else say FAIL iptables "iptables not found" "apt install iptables"; fi
if have "$SYSCTL"; then
  en=$($SYSCTL is-enabled egress-lockdown.service 2>/dev/null); ac=$($SYSCTL is-active egress-lockdown.service 2>/dev/null)
  if [ "$en" = enabled ] && [ "$ac" = active ]; then say PASS egress-unit "egress-lockdown.service enabled and active"
  else say FAIL egress-unit "egress-lockdown.service is-enabled='${en:-?}' is-active='${ac:-?}'" "install -m 0644 infra/egress-lockdown.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable --now egress-lockdown"; fi
else say WARN egress-unit "systemctl not found" "check boot persistence by hand"; fi
EGRESS_FILE_OK=1
if [ "$PROBE" = 1 ]; then
  if [ "$DOCKER_OK" != 1 ]; then say WARN egress-probe "docker missing, probe skipped" ""
  else
    img=$(envval LAB_IMAGE rarefyu/base-lab:dev)
    if ! $DOCKER image inspect "$img" >/dev/null 2>&1; then say WARN egress-probe "lab image $img not present, probe skipped" "build/preload the lab image"
    else
      suf=$(printf '%05x' $((RANDOM*RANDOM % 1048576))); net="rfy-probe-$$-$suf"; br="rfyws$suf"; cn="rfy-probe-$$-$suf"
      probe_cleanup() { $DOCKER rm -f "$cn" >/dev/null 2>&1; $DOCKER network rm "$net" >/dev/null 2>&1; }
      trap probe_cleanup EXIT
      if $DOCKER network create -o "com.docker.network.bridge.name=$br" "$net" >/dev/null 2>&1; then
        gw=$($DOCKER network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$net" 2>/dev/null)
        rtopt=""; rtj=$($DOCKER info --format '{{json .Runtimes}}' 2>/dev/null); [[ "$rtj" == *runsc* ]] && rtopt="--runtime runsc"
        # shellcheck disable=SC2086
        out=$(timeout 60 $DOCKER run --rm --name "$cn" --network "$net" $rtopt --cap-drop ALL --security-opt no-new-privileges --read-only --pids-limit 64 --memory 128m --dns 1.1.1.1 \
          -e GW="$gw" --entrypoint sh "$img" -c '
            p=$(curl -sS -m 8 -o /dev/null -w "%{http_code}" https://1.1.1.1 2>/dev/null); echo "pub=${p:-000}"
            curl -sS -m 4 -o /dev/null http://169.254.169.254/ >/dev/null 2>&1; echo "meta=$?"
            if [ -n "$GW" ]; then curl -sS -m 4 -o /dev/null "http://$GW:80/" >/dev/null 2>&1; echo "gw=$?"; curl -sS -m 4 -o /dev/null "http://$GW:3000/" >/dev/null 2>&1; echo "gw3000=$?"; fi' 2>&1)
        pub=$(printf '%s\n' "$out" | sed -n 's/^pub=//p'); meta=$(printf '%s\n' "$out" | sed -n 's/^meta=//p'); g1=$(printf '%s\n' "$out" | sed -n 's/^gw=//p'); g2=$(printf '%s\n' "$out" | sed -n 's/^gw3000=//p')
        case "$pub" in 2*|3*|4*) say PASS probe-public "public HTTPS from an rfyws bridge works (HTTP $pub)" ;; *) say FAIL probe-public "public HTTPS from a workspace network failed (got '${pub:-no output}')" "check DNS/Docker NAT; egress-lockdown.sh --remove if you just applied it" ;; esac
        if [ -n "$meta" ] && [ "$meta" != 0 ]; then say PASS probe-metadata "169.254.169.254 blocked (curl exit $meta)"; else say FAIL probe-metadata "169.254.169.254 REACHABLE or probe broken (meta='${meta:-none}')" "sudo infra/egress-lockdown.sh"; fi
        if [ -n "$g1" ] && [ "$g1" != 0 ] && [ -n "$g2" ] && [ "$g2" != 0 ]; then say PASS probe-gateway "host gateway $gw blocked on :80 and :3000"; else say FAIL probe-gateway "host gateway $gw reachable or probe broken (:80='${g1:-none}' :3000='${g2:-none}')" "sudo infra/egress-lockdown.sh (RFY-INPUT)"; fi
      else say WARN egress-probe "could not create the probe network" "docker network ls"; fi
      probe_cleanup; trap - EXIT
    fi
  fi
else say INFO egress-probe "live egress probe not run (add --probe, creates a throwaway container)"; fi

# ---- 7. runtime, daemon.json ----------------------------------------------------------------------------------
section "docker runtime and daemon.json"
if [ "$DOCKER_OK" = 1 ]; then
  rt=$($DOCKER info --format '{{json .Runtimes}}' 2>/dev/null)
  [[ "$rt" == *runsc* ]] && say PASS runsc "runsc runtime registered" || say FAIL runsc "runsc runtime not registered" "runsc install && systemctl restart docker; images/base-lab/verify.sh"
  lr=$($DOCKER info --format '{{.LiveRestoreEnabled}}' 2>/dev/null)
  [ "$lr" = true ] && say PASS live-restore "live-restore enabled in the running daemon" || say WARN live-restore "live-restore is '${lr:-unknown}' (a docker restart will restart every workspace)" "infra/setup-docker-address-pools.sh (outside class hours)"
fi
if [ -r "$DAEMON_JSON" ]; then
  if have "$JQ"; then
    if ! $JQ -e . "$DAEMON_JSON" >/dev/null 2>&1; then say FAIL daemon-json "$DAEMON_JSON is not valid JSON" "restore the backup next to it"
    else
      $JQ -e '.runtimes.runsc' "$DAEMON_JSON" >/dev/null 2>&1 && say PASS daemon-runtimes "daemon.json keeps the runsc runtime" || say FAIL daemon-runtimes "daemon.json has no runtimes.runsc (address-pool edit dropped it?)" "runsc install; restore daemon.json from backup"
      pool=$($JQ -r '."default-address-pools"[0] | "\(.base) \(.size)"' "$DAEMON_JSON" 2>/dev/null)
      want=$($JQ -r '."default-address-pools"[0] | "\(.base) \(.size)"' "$REPO_DIR/infra/docker-daemon.json" 2>/dev/null)
      [ -n "$pool" ] && [ "$pool" != "null null" ] && [ "$pool" = "$want" ] && say PASS addr-pools "default-address-pools = $pool" \
        || say FAIL addr-pools "default-address-pools '${pool:-none}' (expected '${want:-?}'): Docker stops at ~30 networks otherwise" "sudo infra/setup-docker-address-pools.sh; infra/check-address-pools.sh 120"
      [ "$($JQ -r '."live-restore"' "$DAEMON_JSON" 2>/dev/null)" = true ] && say PASS daemon-live-restore "daemon.json live-restore true" || say WARN daemon-live-restore "daemon.json has no live-restore: true" "infra/setup-docker-address-pools.sh"
    fi
  else
    say WARN daemon-json "jq not found: cannot verify daemon.json" "apt install jq"
    grep -q runsc "$DAEMON_JSON" && say PASS daemon-runtimes "runsc mentioned in daemon.json (grep only)" || say FAIL daemon-runtimes "no runsc in daemon.json" "runsc install"
    grep -q default-address-pools "$DAEMON_JSON" && say PASS addr-pools "address pools present (grep only)" || say FAIL addr-pools "no default-address-pools in daemon.json" "sudo infra/setup-docker-address-pools.sh"
  fi
else say FAIL daemon-json "$DAEMON_JSON not readable" "provision-vps.sh / setup-docker-address-pools.sh"; fi

# ---- 8. disk ---------------------------------------------------------------------------------------------------
section "disk"
dpath=$(envval DISK_FREE_PATH /data/snapshots); [ -n "$dpath" ] || dpath=/data/snapshots
min_gb=$(num "$(envval DISK_MIN_FREE_GB)" 5); min_pct=$(num "$(envval DISK_MIN_FREE_PCT)" 8); crit_gb=$(num "$(envval DISK_CRITICAL_FREE_GB)" 2)
soft=$(num "$(envval WORKSPACE_DISK_SOFT_MB)" 2048); factor=$(num "$(envval WORKSPACE_DISK_HARD_FACTOR)" 2)
if [ -e "$dpath" ]; then
  read -r total_k avail_k < <($DF -Pk "$dpath" 2>/dev/null | awk 'NR==2{print $2, $4}')
  if [ -n "${avail_k:-}" ] && [ "${total_k:-0}" -gt 0 ] 2>/dev/null; then
    free_gb=$((avail_k/1048576)); pct=$((avail_k*100/total_k)); tot_gb=$((total_k/1048576))
    say INFO disk "$dpath: ${free_gb} GB free of ${tot_gb} GB (${pct}%); thresholds min ${min_gb} GB / ${min_pct}% / critical ${crit_gb} GB"
    if [ "$free_gb" -lt "$crit_gb" ]; then say FAIL disk-free "free ${free_gb} GB is below DISK_CRITICAL_FREE_GB=$crit_gb" "free space or enlarge the disk"
    elif [ "$free_gb" -lt "$min_gb" ] || [ "$pct" -lt "$min_pct" ]; then say FAIL disk-free "free ${free_gb} GB (${pct}%) is below the creation guard (${min_gb} GB / ${min_pct}%): new workspaces get 503 disk_low" "free space, or lower DISK_MIN_FREE_GB/PCT (19 GB box: 3 / 1.5)"
    else say PASS disk-free "free space above the guard"; fi
    if [ "$min_gb" -ge "$((tot_gb/2))" ] 2>/dev/null; then say WARN disk-thresholds "DISK_MIN_FREE_GB=$min_gb is half the disk or more" "on a small box use DISK_MIN_FREE_GB=3 DISK_CRITICAL_FREE_GB=1.5"; fi
    gcap=$(num "$(envval MAX_WORKSPACES_GLOBAL)" 20)
    need=$((gcap*soft/1024))
    if [ "$need" -gt "$((free_gb-min_gb))" ]; then say WARN disk-headroom "cap $gcap x soft quota ${soft} MB = ${need} GB (x$factor to the hard stop) exceeds free-guard (${free_gb}-${min_gb} GB)" "lower WORKSPACE_DISK_SOFT_MB (19 GB box: 200) or the cap, or enlarge the disk"
    else say PASS disk-headroom "cap x soft quota (${need} GB) fits in free space"; fi
  else say WARN disk-free "could not read free space for $dpath" "df -P $dpath"; fi
  d1=$($STAT -c %d "$dpath" 2>/dev/null); d2=$($STAT -c %d "$DOCKER_ROOT" 2>/dev/null)
  if [ -z "$d1" ] || [ -z "$d2" ]; then say WARN disk-same-fs "cannot stat $dpath / $DOCKER_ROOT" ""
  elif [ "$d1" = "$d2" ]; then say PASS disk-same-fs "DISK_FREE_PATH is on the same filesystem as $DOCKER_ROOT"
  else say FAIL disk-same-fs "DISK_FREE_PATH ($dpath) is NOT on the same filesystem as $DOCKER_ROOT: the guard measures the wrong disk" "point DISK_FREE_PATH at a path on the Docker disk (default /data/snapshots)"; fi
else say FAIL disk-free "$dpath does not exist" "mkdir -p /data/snapshots /data/seats (provision-vps.sh)"; fi

# ---- 9. capacity vs the box ------------------------------------------------------------------------------------
section "capacity"
cores=$($NPROC 2>/dev/null || echo 0); cores=$(num "$cores" 0)
memtotal_mb=$(awk '/^MemTotal:/{printf "%d", $2/1024}' "$MEMINFO" 2>/dev/null); memtotal_mb=$(num "$memtotal_mb" 0)
gcap=$(num "$(envval MAX_WORKSPACES_GLOBAL)" 20); pip_=$(num "$(envval MAX_WORKSPACES_PER_IP)" 3)
wmem=$(envval WORKSPACE_MEMORY 2g); wcpu=$(envval WORKSPACE_CPUS 1); wmem_mb=$(to_mb "$wmem")
say INFO box "${cores} vCPU, ${memtotal_mb} MB RAM; MAX_WORKSPACES_GLOBAL=$gcap PER_IP=$pip_ WORKSPACE_MEMORY=$wmem WORKSPACE_CPUS=$wcpu"
if [ "$gcap" -le 3 ] || [ "$wmem_mb" -le 384 ]; then
  say WARN capacity-smoke "smoke-test values, not class-sized (global=$gcap, memory=$wmem)" "class: MAX_WORKSPACES_GLOBAL=60 MAX_WORKSPACES_PER_IP=80 on a box sized by the load test (class-deploy.md, capacity.md)"
fi
if [ "$memtotal_mb" -gt 0 ] && [ "$((gcap*wmem_mb))" -gt "$memtotal_mb" ]; then
  say WARN capacity-mem "cap x memory = $((gcap*wmem_mb)) MB exceeds RAM ($memtotal_mb MB): a full house can OOM the host" "lower WORKSPACE_MEMORY or the cap, or use a bigger box (60 x 2g needs ~128 GB; 60 x 512m ~32 GB)"
elif [ "$memtotal_mb" -gt 0 ]; then say PASS capacity-mem "cap x memory = $((gcap*wmem_mb)) MB fits in RAM ($memtotal_mb MB)"; fi
cpu_milli=$(awk -v c="$wcpu" 'BEGIN{printf "%d", c*1000}')
if [ "$cores" -gt 0 ] && [ "$((gcap*cpu_milli))" -gt "$((cores*4000))" ]; then say WARN capacity-cpu "cap x CPUS = $((gcap*cpu_milli/1000)) vCPU on $cores cores: more than 4x oversubscribed" "load test first (--cpu is the worst case); lower the cap or add cores"; fi
if [ "$(envval SEATS_REQUIRED 0)" = 1 ] && [ "$pip_" -lt "$gcap" ]; then say WARN capacity-per-ip "MAX_WORKSPACES_PER_IP=$pip_ < global $gcap: a class behind one school NAT is capped at $pip_" "set MAX_WORKSPACES_PER_IP=80 for a class of 60"; fi

# ---- 10. seat TTLs ---------------------------------------------------------------------------------------------
section "seats"
sttl=$(num "$(envval SEAT_TTL_MIN)" 480); cttl=$(num "$(envval SEAT_CODE_TTL_MIN)" 1440)
say INFO seat-ttl "SEAT_TTL_MIN=$sttl SEAT_CODE_TTL_MIN=$cttl (a workspace ends at the earlier of the two)"
if [ "$sttl" -lt 120 ] || [ "$cttl" -lt 120 ]; then say WARN seat-ttl-short "a TTL under 2 h will cut a normal class" "SEAT_TTL_MIN=480 SEAT_CODE_TTL_MIN=1440"; fi
if [ "$cttl" -gt 10080 ]; then say WARN seat-ttl-long "class codes live more than 7 days" "shorten SEAT_CODE_TTL_MIN; a leaked code is good that long"; fi
if [ -n "$(envval CONVEX_URL)" ]; then say INFO seat-store "seats in Convex (CONVEX_URL set): check ages with scripts/seats.ts --list"
else
  sf=${SEATS_FILE:-/data/seats/seats.json}
  if [ -e "$sf" ]; then
    age_min=$(( ($(date +%s) - $($STAT -c %Y "$sf" 2>/dev/null || echo "$(date +%s)")) / 60 ))
    if [ "$age_min" -gt "$cttl" ]; then say WARN seat-age "seats file last changed $((age_min/60)) h ago, older than SEAT_CODE_TTL_MIN: codes issued then are EXPIRED" "re-issue on the class day (scripts/seats.ts) or POST /api/admin/seats/:id/expiry"
    else say PASS seat-age "seats file changed $((age_min/60)) h ago (inside the code TTL)"; fi
  else say INFO seat-age "no seats file yet (codes not issued)"; fi
fi

# ---- 11. caddy config freshness --------------------------------------------------------------------------------
section "caddy"
cc=$(cid caddy)
if [ -n "$cc" ]; then
  stale=""
  for f in Caddyfile cloudflare-ips.caddy; do
    if ! $DOCKER exec "$cc" cat "/etc/caddy/$f" 2>/dev/null | cmp -s - "$REPO_DIR/infra/$f"; then stale="$stale $f"; fi
  done
  if [ -z "$stale" ]; then say PASS caddy-fresh "Caddy container has the repo's Caddyfile and Cloudflare ranges"
  else say FAIL caddy-fresh "Caddy container's file(s) differ from the repo:$stale (stale single-file bind mount after rsync)" "docker compose --env-file .env -f infra/compose.yaml up -d --force-recreate caddy"; fi
else say FAIL caddy-fresh "no caddy container" "docker compose up -d caddy"; fi

# ---- 12. HTTP behaviour through Caddy --------------------------------------------------------------------------
section "http behaviour (via Caddy on this host)"
if [ "$HTTP" = 1 ] && have "$CURL"; then
  site=$(envval SITE_ADDRESS ":80")
  if [ -n "${BASE_URL:-}" ]; then base=$BASE_URL; ropt=()
  elif [[ "$site" == :* ]]; then base="http://127.0.0.1${site#:80}"; [ "$site" = ":80" ] && base="http://127.0.0.1"; ropt=()
  else base="https://$site"; ropt=(-k --resolve "$site:443:127.0.0.1"); fi
  uuid=$(cat /proc/sys/kernel/random/uuid 2>/dev/null || echo 00000000-0000-4000-8000-000000000000)
  hc() { $CURL -s -o /dev/null -m 8 -w '%{http_code}' "${ropt[@]}" "$@" 2>/dev/null; }
  c=$(hc "$base/healthz"); [ "$c" = 200 ] && say PASS http-health "GET /healthz -> 200" || say FAIL http-health "GET /healthz -> ${c:-000}" "docker compose logs caddy api; DNS/cert for $site"
  c=$(hc -X POST -H "Origin: $base" -H 'content-type: application/json' -d '{}' "$base/api/playgrounds/$uuid/grade")
  if [ "$ge" = 1 ]; then [ "$c" != 503 ] && say PASS http-grade "grade route reaches the API (HTTP $c) with grading on" || say FAIL http-grade "grade route 503 but grading is on" "remove the @grade block; force-recreate caddy"
  else [ "$c" = 503 ] && say PASS http-grade "grade route -> 503 with grading off" || say FAIL http-grade "grade route -> ${c:-000}, expected 503 with grading off" "restore the @grade block; force-recreate caddy"; fi
  c=$(hc -X POST -H 'Origin: https://evil.invalid' -H 'content-type: application/json' -d '{}' "$base/api/playgrounds")
  [ "$c" = 403 ] && say PASS http-origin "cross-origin POST -> 403" || say FAIL http-origin "cross-origin POST -> ${c:-000}, expected 403" "origin check (#59): check PUBLIC_ORIGINS and that the API is the new build"
  c=$(hc "$base/api/playgrounds/$uuid/files")
  [ "$c" = 404 ] && say PASS http-unknown "unknown workspace id -> 404" || say FAIL http-unknown "unknown workspace id -> ${c:-000}, expected 404" "workspace routes must never create (#58): redeploy api"
  c=$(hc "$base/api/admin/workspaces")
  case "$c" in 401|403|503) say PASS http-admin "admin route without a token -> $c" ;; *) say FAIL http-admin "admin route without a token -> ${c:-000}" "admin routes must refuse anonymous calls" ;; esac
else say INFO http "HTTP checks skipped"; fi

# ---- 12b. admin dashboard (#74) --------------------------------------------------------------------------------
section "admin dashboard (#70/#74)"
# BETTER_AUTH_SECRET: present and not a placeholder is checked under "secrets" above (FAIL there); here only the length floor for session signing.
bas=$(envval BETTER_AUTH_SECRET)
if is_placeholder "$bas"; then say FAIL admin-auth-secret "BETTER_AUTH_SECRET unset or placeholder: sign-in cannot work safely (length ${#bas})" "openssl rand -hex 32 into .env; docker compose up -d api"
elif [ "${#bas}" -lt 32 ]; then say WARN admin-auth-secret "BETTER_AUTH_SECRET is short (length ${#bas}, want >= 32)" "openssl rand -hex 32 (rotating it signs everyone out)"
else say PASS admin-auth-secret "BETTER_AUTH_SECRET set, length ${#bas}"; fi
ae=$(envval ADMIN_EMAILS)
if [ -n "$ae" ]; then
  n=$(printf '%s' "$ae" | tr ',' '\n' | grep -cE '^[[:space:]]*[^[:space:]@*]+@[^[:space:]@*]+[[:space:]]*$')
  [ "$n" -ge 1 ] && say PASS admin-emails "ADMIN_EMAILS lists $n valid address(es) (honoured only once the account's email is marked verified)" \
    || say WARN admin-emails "ADMIN_EMAILS is set but has no valid plain address (wildcards and domains are ignored)" "comma list of full emails"
else say WARN admin-emails "ADMIN_EMAILS is empty: only accounts with role=admin can open /admin" "create one: infra/RUNBOOK.md 'Admin dashboard', docs/labs-platform/admin-dashboard.md"; fi
if [ "$(envval ENABLE_SIGNUP)" = 1 ]; then say WARN admin-signup "ENABLE_SIGNUP=1: public account sign-up is OPEN (anyone can mint accounts and probe sign-in)" "leave ENABLE_SIGNUP empty in production; docker compose up -d api"
else say PASS admin-signup "sign-up is closed (ENABLE_SIGNUP not 1)"; fi
if [ "$DOCKER_OK" = 1 ]; then
  pc=$(cid postgres)
  if [ -n "$pc" ]; then
    # read-only catalogue query: the auth tables and the two columns the admin gate reads
    sql="select (select count(*) from information_schema.tables where table_schema='public' and table_name in ('user','session','account','verification','organization','member','invitation')), (select count(*) from information_schema.columns where table_schema='public' and table_name='user' and column_name in ('role','email_verified'))"
    got=$($DOCKER exec "$pc" psql -U "$(envval POSTGRES_USER labs)" -d "$(envval POSTGRES_DB labs)" -tA -c "$sql" 2>/dev/null | tr -d '[:space:]')
    case "$got" in
      7\|2) say PASS admin-migration "auth tables present (7/7) with user.role and user.email_verified" ;;
      [0-9]*\|[0-9]*) say FAIL admin-migration "auth migration NOT fully applied (tables|columns = $got, want 7|2)" "docker compose --env-file .env -f infra/compose.yaml exec api bun packages/auth/src/migrate.ts" ;;
      *) say WARN admin-migration "could not query postgres for the auth tables" "docker compose exec postgres psql -U labs -c '\\dt'" ;;
    esac
  else say WARN admin-migration "no postgres container: cannot check the auth migration" "docker compose up -d postgres"; fi
fi
if [ "$HTTP" = 1 ] && have "$CURL"; then
  hh() { $CURL -s -o /dev/null -D - -m 8 "${ropt[@]}" "$@" 2>/dev/null | tr -d '\r'; }
  status_of() { printf '%s\n' "$1" | awk 'toupper($1) ~ /^HTTP/ {c=$2} END{print c}'; }
  for p in /admin /admin/__data.json /api/dash/me /api/admin/workspaces; do
    h=$(hh "$base$p"); st=$(status_of "$h")
    if [ -z "$st" ]; then say FAIL "admin-nostore" "GET $p: no response through Caddy" "docker compose logs caddy web api"; continue; fi
    ccs=$(printf '%s\n' "$h" | grep -i '^cache-control:' | cut -d: -f2- | tr -d ' ' | tr '[:upper:]' '[:lower:]' | tr '\n' ' ')
    if [ "${ccs% }" = "no-store" ]; then say PASS "nostore$p" "GET $p -> $st with Cache-Control: no-store"
    else say FAIL "nostore$p" "GET $p -> $st with Cache-Control '${ccs:-none}', want exactly no-store (Cloudflare could cache it)" "the Caddy container is stale or the Caddyfile lost the @adminedge block: force-recreate caddy"; fi
  done
  st=$(status_of "$(hh "$base/api/dash/me")")
  [ "$st" = 401 ] && say PASS admin-dash-401 "/api/dash/me without a session -> 401" || say FAIL admin-dash-401 "/api/dash/me without a session -> ${st:-000}, want 401" "the dashboard API must refuse anonymous calls: redeploy api"
  st=$(status_of "$(hh "$base/admin")")
  case "$st" in 301|302|303|307|308|401|403) say PASS admin-page-gated "/admin without a session -> $st (not rendered)" ;; *) say FAIL admin-page-gated "/admin without a session -> ${st:-000}, want a redirect to /sign-in" "the admin gate is not working: redeploy web and api" ;; esac
else say INFO admin-http "admin HTTP checks skipped"; fi

# ---- 13. preview origin ----------------------------------------------------------------------------------------
section "preview origin"
pot=$(envval PREVIEW_ORIGIN_TEMPLATE)
if [ -z "$pot" ]; then say PASS preview-mode "default sandbox mode: previews on the lab origin under a CSP sandbox (PREVIEW_ORIGIN_TEMPLATE empty)"
else
  [[ "$pot" == https://* ]] && say PASS preview-https "preview template is HTTPS (needed for the __Host- cookie)" || say FAIL preview-https "PREVIEW_ORIGIN_TEMPLATE must be https:// (got '$pot')" "use an https template; the __Host- session cookie needs Secure"
  [ -n "$(envval PUBLIC_ORIGINS)" ] && say PASS preview-public-origins "PUBLIC_ORIGINS set" || say FAIL preview-public-origins "PUBLIC_ORIGINS empty: the API refuses to boot with a preview origin" "PUBLIC_ORIGINS=https://<lab host>"
  [[ "$(envval BETTER_AUTH_URL)" == https://* ]] && say PASS preview-auth-url "BETTER_AUTH_URL is https" || say WARN preview-auth-url "BETTER_AUTH_URL is not https" "set it to the public https URL"
  ls "$REPO_DIR"/infra/preview-origin.d/*.caddy >/dev/null 2>&1 && say PASS preview-caddy "preview-origin.d has a Caddy block" || say FAIL preview-caddy "no infra/preview-origin.d/*.caddy: preview hosts will not route" "cp infra/preview-origin.caddy.example infra/preview-origin.d/preview.caddy; force-recreate caddy"
  [ -n "$(envval PREVIEW_SITE_ADDRESS)" ] && say PASS preview-site "PREVIEW_SITE_ADDRESS set" || say FAIL preview-site "PREVIEW_SITE_ADDRESS empty" "e.g. *.preview-domain.example"
  [[ "$pot" != *"{label}"* ]] && say WARN preview-shared "shared preview origin: every student's preview shares one origin (opaque sandbox only)" "prefer https://p-{label}.<separate-domain>"
  lab=$(envval SITE_ADDRESS); ph=${pot#*://}; ph=${ph%%/*}
  r1=$(printf '%s' "${lab:-x}" | awk -F. 'NF>=2{print $(NF-1)"."$NF}'); r2=$(printf '%s' "$ph" | awk -F. 'NF>=2{print $(NF-1)"."$NF}')
  [ -n "$r1" ] && [ "$r1" = "$r2" ] && say WARN preview-domain "preview and lab share the registrable domain $r1 (cookie tossing, vps-deploy-notes.md)" "use a separate registrable domain for previews"
fi

# ---- 14. ufw ---------------------------------------------------------------------------------------------------
section "firewall"
if have "$UFW"; then
  us=$($UFW status 2>/dev/null)
  if printf '%s' "$us" | grep -qi '^Status: active'; then
    say PASS ufw "ufw active"
    extra=$(printf '%s\n' "$us" | awk '/ALLOW/ && $1 !~ /\(v6\)/ {print $1}' | sed 's#/.*##' | grep -E '^[0-9]+$' | grep -vxE '22|80|443' | sort -u | tr '\n' ' ')
    [ -z "${extra// }" ] || say WARN ufw-ports "ufw allows extra ports: $extra" "ufw delete allow <port>; only 22/80/443 expected"
  else say WARN ufw "ufw inactive (fine only if a provider firewall allows 22/80/443 only)" "ufw allow 22,80,443/tcp && ufw enable (keep your ssh session open and allow 22 first)"; fi
else say WARN ufw "ufw not installed" "rely on a provider firewall (Hetzner Cloud Firewall: inbound 22/80/443)"; fi

# ---- 15. leftovers ---------------------------------------------------------------------------------------------
section "leftover rfy-* resources"
if [ "$DOCKER_OK" = 1 ]; then
  ws=$($DOCKER ps -a --filter label=rfy.workspace --format '{{.Names}}' 2>/dev/null | grep -c .)
  sb=$($DOCKER ps -a --filter label=rfy.sandbox --format '{{.Names}}' 2>/dev/null | grep -c .)
  sv=$($DOCKER volume ls -q --filter label=rfy.sandbox 2>/dev/null | grep -c .)
  pt=$($DOCKER network ls --format '{{.Name}}' 2>/dev/null | grep -cE '^rfy-(pooltest|probe)-')
  orphan=0
  for n in $($DOCKER network ls --format '{{.Name}}' 2>/dev/null | grep -E '^rfy' | grep -vE '^rfy-(pooltest|probe)-'); do
    k=$($DOCKER network inspect -f '{{len .Containers}}' "$n" 2>/dev/null); [ "${k:-1}" = 0 ] && orphan=$((orphan+1))
  done
  [ "$sb" = 0 ] && [ "$sv" = 0 ] && say PASS left-sandbox "no leftover grading sandboxes" || say WARN left-sandbox "$sb sandbox container(s), $sv sandbox volume(s) left" "docker rm -f \$(docker ps -aq --filter label=rfy.sandbox); the API reaper also clears them"
  [ "$pt" = 0 ] && say PASS left-pooltest "no leftover test networks" || say WARN left-pooltest "$pt leftover rfy-pooltest/probe network(s)" "docker network ls | grep -E 'rfy-(pooltest|probe)-' ; docker network rm <name>"
  [ "$orphan" = 0 ] && say PASS left-networks "no workspace network without a container" || say WARN left-networks "$orphan rfy network(s) with no container attached" "POST /api/admin/reconcile, or docker network rm <name>"
  [ "$ws" = 0 ] && say PASS left-workspaces "no workspace containers (expected before class)" || say INFO left-workspaces "$ws workspace container(s) exist (fine during class; before class POST /api/admin/reconcile)"
  # ---- 16. images ----
  section "images"
  pgrepo=$(grep -E '^\s*image: postgres:' "$REPO_DIR/infra/compose.yaml" | head -n1 | awk '{print $2}')
  pgrun=$($DOCKER ps --filter "label=com.docker.compose.service=postgres" --format '{{.Image}}' 2>/dev/null | head -n1)
  if [ -n "$pgrepo" ] && [ "$pgrepo" = "$pgrun" ]; then say PASS img-postgres "running postgres image = pinned $pgrun"; else say WARN img-postgres "running postgres '${pgrun:-none}' vs pinned '${pgrepo:-?}'" "docker compose up -d postgres (same major version only)"; fi
  cprepo=$(grep -E '^\s*image: caddy:' "$REPO_DIR/infra/compose.yaml" | head -n1 | awk '{print $2}')
  cprun=$($DOCKER ps --filter "label=com.docker.compose.service=caddy" --format '{{.Image}}' 2>/dev/null | head -n1)
  [ -n "$cprepo" ] && [ "$cprepo" = "$cprun" ] && say PASS img-caddy "running caddy image = pinned $cprun" || say WARN img-caddy "running caddy '${cprun:-none}' vs pinned '${cprepo:-?}'" "docker compose up -d --force-recreate caddy"
  pc=$(cid postgres)
  if [ -n "$pc" ]; then
    pv=$($DOCKER exec "$pc" cat /var/lib/postgresql/data/PG_VERSION 2>/dev/null | tr -d '[:space:]')
    want=${pgrepo#postgres:}; want=${want%%.*}
    [ -n "$pv" ] && [ "$pv" = "$want" ] && say PASS pg-data "pgdata volume is Postgres $pv, matches the image" || say FAIL pg-data "pgdata PG_VERSION '${pv:-?}' vs image major '${want:-?}'" "do not start a different major on this volume; pg_dump, then migrate"
  fi
  img=$(envval LAB_IMAGE rarefyu/base-lab:dev)
  $DOCKER image inspect "$img" >/dev/null 2>&1 && say PASS lab-image "lab image $img present locally (the proxy never pulls)" || say FAIL lab-image "lab image $img not present locally" "docker build -t $img images/base-lab (or docker load)"
  case "$img" in *@sha256:*) say PASS lab-image-pin "LAB_IMAGE pinned by digest" ;; *) say WARN lab-image-pin "LAB_IMAGE '$img' is a tag, not a digest" "images/base-lab/push.sh prints the digest; pin it for class day" ;; esac
fi

# ---- reminders -------------------------------------------------------------------------------------------------
section "reminders (not checked)"
say INFO reminder-keys "Per-seat OpenCode Go keys are never read by this script. After class: revoke all seats, then rotate/delete the keys with the provider."
say INFO reminder-backup "Back up /data/snapshots (kept 7 days) and pgdata (pg_dump) before deleting the box; /data/seats/seats.json holds keys in plaintext, so destroy it after class."
say INFO reminder-rotate "Rotate ADMIN_TOKEN after class; snapshot the .env (secrets) somewhere private before the deploy."
say INFO reminder-gate "Load test (#46) is the capacity gate: bun scripts/loadtest.ts ... must pass at the class size before the cap is set."

printf '\nSummary: %s PASS, %s WARN, %s FAIL\n' "$NPASS" "$NWARN" "$NFAIL"
[ "$NFAIL" = 0 ]
