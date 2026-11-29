#!/usr/bin/env bash
# Regenerate infra/cloudflare-ips.caddy from Cloudflare's published lists (run by an operator, never at runtime).
# usage: infra/refresh-cloudflare-ips.sh [--check]   --check: only report whether the committed file is current.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); OUT="$HERE/cloudflare-ips.caddy"; TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
v4=$(curl -fsS https://www.cloudflare.com/ips-v4); v6=$(curl -fsS https://www.cloudflare.com/ips-v6)
[[ -n "$v4" && -n "$v6" ]] || { echo "empty list from Cloudflare; not touching $OUT" >&2; exit 1; }
{
  echo "# Cloudflare edge ranges: the ONLY peers whose forwarded-IP headers Caddy believes (see Caddyfile)."
  echo "# Source: https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6 — snapshot taken $(date -u +%F)."
  echo "# Never fetched at runtime. Refresh with infra/refresh-cloudflare-ips.sh (see docs/labs-platform/vps-deploy-notes.md)."
  echo "trusted_proxies static \\"
  printf '%s\n%s\n' "$v4" "$v6" | grep -E '^[0-9a-fA-F:.]+/[0-9]+$' | sed 's/^/  /; s/$/ \\/' | sed '$ s/ \\$//'
} > "$TMP"
if [[ "${1:-}" == "--check" ]]; then
  diff <(grep -v '^#' "$OUT") <(grep -v '^#' "$TMP") >/dev/null && echo "up to date" || { echo "STALE: run infra/refresh-cloudflare-ips.sh, review the diff, redeploy caddy"; exit 1; }
else
  mv "$TMP" "$OUT"; trap - EXIT; echo "wrote $OUT"; git -C "$HERE" diff --stat -- cloudflare-ips.caddy || true
fi
