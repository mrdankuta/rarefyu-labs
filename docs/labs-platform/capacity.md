# Capacity: client IP, rate limits, disk, address pools (spec #56 / ticket #64)

## 1. Real client IP
Browser -> Cloudflare -> Caddy (host network) -> API on 127.0.0.1. `infra/Caddyfile` sets `trusted_proxies static <Cloudflare ranges>`
(`infra/cloudflare-ips.caddy`) and `client_ip_headers CF-Connecting-IP`, so Caddy believes forwarded headers only from Cloudflare and
otherwise uses the socket peer. It then SETS `X-Real-Client-IP {client_ip}` (replacing any inbound copy). The API (`client-ip.ts`) trusts only
that header, and only when the TCP peer is loopback; other peers are identified by socket address. Proof: `infra/check-client-ip.sh`.
Refresh the ranges (operator, never at runtime): `infra/refresh-cloudflare-ips.sh`, review the diff, `docker compose ... up -d caddy`;
`--check` says whether the committed list is current. Check about monthly and before class.

## 2. Rate limits (token buckets, in memory, env `RATE_<NAME>_BURST` / `_PER_MIN`)
Sized for 60 students behind ONE NAT IP claiming in the same minute. Over limit: 429 `{code:"rate_limited", retryAfterSec}` + `Retry-After`.
| Name | Key | Burst | Per min |
|---|---|---|---|
| CREATE_IP | real IP | 150 | 90 |
| CREATE_SESSION | session/user | 6 | 6 |
| CLAIM_IP | real IP | 300 | 200 |
| CLAIM_CODE | (IP, code) | 15 | 15 |
| CLAIM_MISS (wrong codes) | real IP | 120 | 30 |
| ADMIN_FAIL | real IP | 20 | 10 |
| GRADE_IP / GRADE_WS | IP / workspace | 60 / 3 | 60 / 6 |
The admin token is exempt from the creation limiter. Buckets are LRU-capped (20,000). A student who mistypes is held per code, not per class.

## 3. Disk
SOFT quota, enforced by the API, not the filesystem. The container root is read-only and `/tmp` is RAM, so the home volume is the only disk a student can fill.
- Reaper (every `DISK_CHECK_INTERVAL_SEC`=60) measures `du -sxk $HOME` per running workspace. Over `WORKSPACE_DISK_SOFT_MB` (2048): uploads/saves refused (413 `disk_quota`), notice + `disk` field; deletes still work. Over soft x `WORKSPACE_DISK_HARD_FACTOR` (2): workspace stopped (files kept; reopening it gives a minute before the next pass stops it again if still over).
- Host guard: new workspaces get 503 `disk_low` below `DISK_MIN_FREE_GB` (5) or `DISK_MIN_FREE_PCT` (8) free on `DISK_FREE_PATH` (set it to a bind-mounted host path such as `/data/snapshots`). Below `DISK_CRITICAL_FREE_GB` (2) the reaper stops the biggest workspace each pass. `GET /api/admin/workspaces` shows it.
- NOT hard: a student can write up to ~one reaper interval of data past the limit. The VPS is ext4 on /dev/sda1 + overlay2, where `--storage-opt size=` does not work. Later options: put `/var/lib/docker` on xfs with `pquota` (then Docker volume/container size options work; untested here), or per-workspace loopback ext4 images (needs mount privileges the API lacks).

## 4. Docker address pools
`infra/docker-daemon.json`: `10.200.0.0/15` size 24 = 512 networks (Docker's default gives ~30 and fails with "all predefined address pools have been fully subnetted"). Chosen to avoid 172.17-31 (docker0/compose), 192.168/16, 100.64/10 and Hetzner private networks (default 10.0.0.0/16 style); change it if your private network uses 10.200/15. Apply with `infra/setup-docker-address-pools.sh` (idempotent, `--dry-run`), which also sets `live-restore`; the first restart restarts containers, so do it outside class. Verify: `infra/check-address-pools.sh 120`. Not run on the dev machine (its daemon keeps default pools and stops at 29; checked by arithmetic: 2^(24-15)=512). Egress rules match bridge names (`rfyws+`), so pools need no firewall change.

## Class-day caps (set in the VPS `.env`, ticket #68)
`MAX_WORKSPACES_GLOBAL` = 80% of the last passing load-test stage (about 60 for 60 students on a right-sized box); `MAX_WORKSPACES_PER_IP` >= class size (80), because the whole class shares one NAT IP. The 20/3 defaults are smoke-test values.
