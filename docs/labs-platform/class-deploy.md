# Class-day deployment runbook (30–60 students, one hourly VPS)

Goal: a public URL where each student opens their own workspace (terminal, editor, preview, `opencode`
already signed in). One ordinary VPS billed by the hour, created for the class and deleted after.
Day-2 operations live in `infra/RUNBOOK.md`; this document is the sequence for a class. **Taking the existing smoke-test VPS to a hardened class box: section 9** (ordered steps with rollbacks), checked by `sudo infra/preclass-check.sh`; finding status: `security-status.md`.

**Status of what has actually been verified.** Verified on a laptop: the stack with Docker (runc), seat
codes, key injection with fake keys, resume. **Not verified until you do steps 3–5 on the VPS:** gVisor
(`runsc`) isolation (#31), capacity for your class size (#46), `provision-vps.sh` on a fresh machine, HTTPS,
and a real model key. Do those at least two days before the class, not the morning of.

## 0. Decisions and inputs (T-7 days)

| Need | Notes |
|---|---|
| Domain | e.g. `labs.yourdomain.com`; you must be able to add one DNS A record |
| Model keys | One key per student (e.g. OpenCode Go, $10 individual or $20 Teams seat). Buy right before class (no proration on mid-period joins for Teams) |
| Student list | CSV `label,key` — one line per student (a few spares) |
| VPS | Ubuntu 24.04 or Debian 12, x86_64 or arm64, **no KVM needed**. Start from 16 vCPU / 64 GB / 200 GB for 60 students and let the load test confirm. Hetzner's 16 vCPU/64 GB class was roughly €275–280/month (about €0.40–0.50/hour) in Nov 2026 per third-party listings; check the provider's price page. Hourly billing means a few days costs a few euros |
| A second pair of hands | Someone to watch `docker stats` and answer "my code doesn't work" during the first 10 minutes |

## 1. Create the server (T-2 days)

1. Create the VPS with your SSH key. Note the IPv4 address.
2. DNS: `A labs.yourdomain.com -> <ip>` (TTL 300). Wait until `dig +short labs.yourdomain.com` shows it.
3. SSH in as root, then:

```sh
git clone https://github.com/mrdankuta/rarefyu-labs && cd rarefyu-labs
sudo ./infra/provision-vps.sh      # Docker, gVisor, firewall, base image, runsc verification, /data dirs
```

`provision-vps.sh` stops if the gVisor smoke test or the 15-check image verification fails. If it fails,
**stop and tell me the output** — that is exactly what issue #31 is for.

## 2. Configure and start

```sh
cp .env.example .env
for v in ADMIN_TOKEN PREVIEW_SECRET BETTER_AUTH_SECRET; do sed -i "s|^$v=.*|$v=$(openssl rand -hex 32)|" .env; done
sed -i "s|^SITE_ADDRESS=.*|SITE_ADDRESS=labs.yourdomain.com|; s|^BETTER_AUTH_URL=.*|BETTER_AUTH_URL=https://labs.yourdomain.com|" .env
grep -E '^(DRIVER|SEATS_REQUIRED|SEAT_TTL_MIN|MAX_WORKSPACES)' .env      # DRIVER must be docker-gvisor
docker compose -f infra/compose.yaml up -d --build
curl -s https://labs.yourdomain.com/healthz        # {"ok":true,...} once Caddy has its certificate
```

Save `ADMIN_TOKEN` in a password manager. It controls the kill switch and the student keys.

## 3. Prove isolation (issue #31)

```sh
RUNTIME=runsc images/base-lab/verify.sh              # all 15 must PASS
docker run --rm --runtime runsc rarefyu/base-lab:dev dmesg 2>&1 | head -3   # gVisor kernel banner, not the host's
```

Record results under "Findings" in `docs/labs-platform/gvisor-spike.md`. Also check by hand that
`opencode` starts and websockets/hot reload work through a preview (the loadtest in step 4 covers preview).

## 4. Find the capacity (issue #46)

```sh
MAX_WORKSPACES_GLOBAL=200 MAX_WORKSPACES_PER_IP=200 docker compose -f infra/compose.yaml up -d
ADMIN_TOKEN=... bun scripts/loadtest.ts --base https://labs.yourdomain.com \
  --stages 10,20,30,45,60 --hold 90 --cpu --cpus 16
```

Take the recommended cap (80% of the last passing stage), put it in `.env` as `MAX_WORKSPACES_GLOBAL`,
and `docker compose -f infra/compose.yaml up -d` again. If 60 students don't fit, either use a bigger VPS
or lower `WORKSPACE_CPUS` / `WORKSPACE_MEMORY` and re-run. `--cpu` is the worst case; real students mostly
idle between commands, and idle workspaces hibernate after 20 minutes.

## 5. Load the class (T-1 day)

```sh
# students.csv: label,key   (one per line; # for comments). Keep it off the server and out of git.
ADMIN_TOKEN=... API=https://labs.yourdomain.com bun scripts/seats.ts students.csv > codes.csv
```

Or from the browser: sign in as an admin, open `/admin`, **Seats > Create seats...** (paste the same `label,key` lines, or give labels plus one shared key), then copy or download the codes (shown once). The same section revokes, shortens/extends and replaces keys; see `admin-dashboard.md` section 7c for what it does and the secrecy rules. The script keeps working.

`codes.csv` is `label,code`. Hand each student their own code (slide, printed slip, or DM). Then set
`SEATS_REQUIRED=1` in `.env` and re-up so only code holders can start workspaces.

**Real-key test (do this once, with your own seat):** open the URL, enter a code, run `opencode`, send one
prompt and confirm a reply comes back. This is the only step that proves the model side works.

## 6. Rehearsal (T-1 day, 30 minutes)

- Three people open the URL on different devices/networks with three different codes. Each runs `opencode`.
- One student closes the tab, then re-enters their code from a phone: they must land in the same workspace.
- Start a web app on port 3000 in one workspace and open the Preview tab.
- Kill drill: run the kill switch (`infra/RUNBOOK.md` §2) and confirm workspaces vanish, then resume creation.
  Re-enter a code afterwards: it must create a fresh workspace with the key present.

## 7. Class day

**T-60 min:** `docker compose -f infra/compose.yaml ps`, `curl .../healthz`, free disk (`df -h /`), and
`docker ps --filter label=rfy.workspace` should be empty. Confirm `SEATS_REQUIRED=1`.

**During:**
- `watch -n5 'docker stats --no-stream | head -20; uptime; free -h'` in a spare terminal.
- **Restarting the API is safe for workspaces** (`session-store.ts` flushes sessions to `/data/seats/sessions.json` every 5 s and on
  shutdown, and `index.ts` reloads them before the reconciler runs; students' home volumes and snapshots are on disk). Still, avoid
  it mid-class: open terminals and agent streams drop for a few seconds, and in-memory counters and rate-limit buckets reset.
- Student cannot get in: `scripts/seats.ts --list` shows each seat's `status` (`active`, `expired`, `revoked`) and
  whether it has a workspace. Codes are masked in the listing (`AB••-••••`): they are shown in full only when issued.
- A key stops working (rate limit or leak): revoke with `DELETE /api/admin/seats/:id`, re-add that student
  with a new key, hand out the new code. Revocation destroys that student's workspace.
- Seat lifecycle (#63): see "Seat lifecycle" below.
- Runaway workspace: `docker stats`, then `docker rm -f rfy-<id>`.
- Workspaces live 8 h (`SEAT_TTL_MIN`) and hibernate after 20 idle minutes; files survive hibernation. Class codes are valid
  24 h from issue (`SEAT_CODE_TTL_MIN`); the workspace never outlives its code.

**Student guidance to put on the first slide:** open the URL, enter your code, run `opencode`. Download a
snapshot (top-right) before you leave if you want to keep your work: the server is deleted after the class.

## 8. After the class

1. Tell students to download their snapshots, or do it for them via `/data/snapshots` (kept 7 days).
2. `docker compose -f infra/compose.yaml down` then copy `/data/snapshots` somewhere safe.
3. **Delete the VPS** (billing is hourly; a powered-off server still bills for its disk). Delete or rotate the
   model keys with the provider. `/data/seats/seats.json` contained all the keys in plaintext.
4. Record the real capacity, cost and anything that broke in `docs/labs-platform/load-test.md` for next time.

## Known gaps you may hit

- No login: a class code is the only credential. A student who shares their code shares their workspace and key.
- In-memory sessions: see "Do not restart the API".
- `opencode` default model is `opencode-go/muse-spark-1.3-contributor`; change with `SEAT_DEFAULT_MODEL` if the plan's allowed models differ.
- Claude Code is installed but unconfigured; it needs the student's own Anthropic login/key.
- Student egress reaches the PUBLIC internet only (they need npm/pip/the model API): the host, cloud metadata and private ranges are
  blocked by `infra/egress-lockdown.sh` (section 9d). There is no allowlist, so abuse control against public hosts is the
  per-workspace CPU/memory/pid limits and the kill switch.


## Seat lifecycle: expiry, revocation, reclaim rotation (security hardening #56/#63)

A class code is a bearer secret for a workspace and the model key inside it, so it has a life.

**Expiry (absolute, not idle).** Every seat has `expiresAt`, fixed when it is issued: now + `SEAT_CODE_TTL_MIN`
(default 24 h), or `expiresInMin` on `POST /api/admin/seats`. Activity never extends it; idleness is separate
(workspaces hibernate after 20 idle minutes and wake on use, which keeps the files). It is enforced at claim (`403`
`code: seat_expired`) and on **every** workspace request, terminal/preview/agent websocket upgrade and signed preview link
through the one workspace gate, plus a sweep each minute for sessions that make no requests. At expiry the open sockets and
streams are closed, the work is snapshotted (kept for the normal 7-day retention, downloadable by its owner) and the
workspace destroyed. The new workspace's own lifetime is clamped to the seat's expiry. End a class early or extend it:
`POST /api/admin/seats/:id/expiry {"expiresInMin": 0}` (0 = now; a revoked seat cannot be extended).

**Revocation.** `DELETE /api/admin/seats/:id` revokes one seat; `POST /api/admin/seats/revoke {"batch": "<id>"}` revokes
everything one add call issued (the `batch` in the create response and listing); `{"all": true}` revokes every seat.
Immediate: the validity cache is dropped in the same call, open sockets and streams are closed, the workspace is
destroyed **without** a snapshot (the instructor withdrew trust; the key lives in it) and signed preview links stop. Idempotent
(`{"ok":true,"already":true}` the second time; `404` only for an id that never existed). The seat record is kept so the
listing says `revoked`, but its stored key is wiped. Audited: `seat-revoke` (seat id, workspace id; never the code or key) in
the teach audit trail and as one `[audit]` log line. Revoking in the seat backend behind the API's back (Convex dashboard) is
noticed within the 5 s validity cache.

**Reclaim rotation.** Entering the class code again from another browser/device resumes the SAME workspace (files kept)
but issues a new session id and invalidates the previous one: the old device gets `403 seat_moved` on HTTP, its terminal,
agent and preview sockets and agent streams are closed, and its signed preview links (bound to a rotation generation) stop.
Two tabs in the same browser share the cookie, so re-entering the code there rotates nothing. If two devices claim at once,
the claim processed last wins, deterministically; exactly one cookie works afterwards. Rotated-away ids are remembered (last 8)
only to tell their holder "opened on another device"; any other stranger just gets `403 not your workspace`.

The lab page shows a clear message with a class-code box for each case ("This seat was opened on another device", "Your
class has ended", "This seat was ended by your instructor") instead of a spinner.

**Which clock wins (two settings, one rule).** `SEAT_CODE_TTL_MIN` (default 24 h) is how long the *code* lives, counted from
the day it is issued. `SEAT_TTL_MIN` (default 8 h) is how long one *workspace* lives, counted from the student's first
claim. A workspace ends at the **earlier** of the two; neither extends the other, and idle time counts for neither (idle
only hibernates: files stay, the next request wakes it). So a 3-hour class that starts at 09:00 is never cut at 10:00; a
code issued at 08:30 lasts to 08:30 the next day. Issue codes on the day of the class, or pass `expiresInMin` when you
create them (a code made on Friday for Monday is dead by Monday). If a class overruns, extend with
`POST /api/admin/seats/:id/expiry {"expiresInMin": 120}`: the live workspace is lifted to match (up to its 8 h life) and
shortening a class pulls it in with the usual 15-minute warning.

**Seats that existed before this change** get `createdAt + SEAT_CODE_TTL_MIN` (Convex rows: `+ 24 h`). A seat issued more
than a day ago is therefore expired right after you deploy: re-issue it or extend it first.

**Keeping the work at the end of a class.** When a code expires, the workspace is snapshotted (`${SNAPSHOT_DIR}/<workspace
id>.tar.gz`, `/data/snapshots` in the compose file; the `/home/student/workspace` folder only: the model key lives in the
home folder next to it and is not in the tarball) and destroyed. The student's "Your class has ended" page shows a
**Download my work** link for 7 days (same browser only). Snapshots older than 7 days are deleted by the minute sweep,
by file age. An API restart forgets the destroyed workspace (the download link goes with it) but the tarball stays on
disk until it ages out: the instructor finds the workspace id in the audit trail (`seat-expired`) and copies the file
off the server. Revocation takes **no** snapshot. Disk: one tarball per student per class; node_modules are included,
so budget for it or clear `/data/snapshots` after collecting.

Limits: the 5-minute reconcile and a restart do not change any of this (rotation state is in the persisted session record).

## 9. Class-ready procedure: from the smoke-test VPS to a hardened class box (#68)

The ordered operator steps for the live box, after the security hardening of spec #56 landed. Everything here runs **on the
VPS as root in `/opt/rarefyu-labs`**, outside class hours, and none of it is automated from the repo. Each risky step has a
rollback. Run the checklist before and after: `sudo infra/preclass-check.sh` (read-only, prints PASS/FAIL/WARN with a fix hint,
exits non-zero on any FAIL; `--probe` adds a live egress test from a throwaway container). Findings and what is still open:
`docs/labs-platform/security-status.md`. Sections 1-8 above still describe a first deploy; this one supersedes their
firewall/socket/limits advice. Do steps 1-5 at least two days before the class.

### a. Pre-deploy checks (nothing changes)
```sh
cd /opt/rarefyu-labs
grep '^ADMIN_TOKEN=' .env | cut -d= -f2- | tr -d '\n' | wc -c                  # length only, never the value; needs >= 24 (quotes count: subtract 2)
df -h / /data /var/lib/docker; free -h; nproc                                  # disk headroom (19 GB box: tight) and box size
cp -p .env ~/env.backup.$(date +%F-%H%M); chmod 600 ~/env.backup.*              # snapshot of the .env (it holds secrets: keep it off git)
for i in api web docker-proxy; do docker tag "$(docker compose --env-file .env -f infra/compose.yaml images -q $i 2>/dev/null | head -1)" rfy-prev/$i:$(date +%F) 2>/dev/null; done
docker tag rarefyu/base-lab:dev rarefyu/base-lab:prev-$(date +%F)               # previous images, for a fast rollback
cp -a /etc/docker/daemon.json ~/daemon.json.backup; iptables-save > ~/iptables.backup; ufw status verbose > ~/ufw.backup
sudo infra/preclass-check.sh | tee ~/preclass-before.txt                        # the "before" picture; expect many FAIL/WARN
```
If `ADMIN_TOKEN` is under 24 characters or the placeholder, fix it first (`openssl rand -hex 32` into `.env`); the admin routes
are disabled (503) until then. Seats issued more than a day before the deploy are expired by #63: re-issue them on the class day.

### b. Deploy order
```sh
# from your laptop (never rsync .env or /data):
git ls-files -z | rsync -az --from0 --files-from=- ./ root@HOST:/opt/rarefyu-labs/
# on the box:
docker build -t rarefyu/base-lab:dev images/base-lab && RUNTIME=runsc images/base-lab/verify.sh   # the proxy never pulls: the image must exist locally
docker compose --env-file .env -f infra/compose.yaml build docker-proxy api web
docker compose --env-file .env -f infra/compose.yaml up -d docker-proxy                 # wait until healthy: docker compose ... ps
docker compose --env-file .env -f infra/compose.yaml up -d --build                      # api, web, postgres, caddy
docker compose --env-file .env -f infra/compose.yaml up -d --force-recreate caddy       # REQUIRED after every rsync: the Caddyfile is a single-file bind mount and goes stale
bunx convex deploy                                                                       # ONLY if seats live in Convex (CONVEX_URL set), from a machine with the Convex login; see convex-seats.md
```
**Rollback:** `git checkout <previous-commit>`, rsync again, `up -d --build --force-recreate`, or retag the saved images
(`docker tag rfy-prev/api:<date> <image>`). The api restart keeps workspaces (sessions are restored from `/data/seats/sessions.json`) but drops open terminals for a few seconds: avoid it mid-class.
Postgres 16.x data is compatible; never start a different major on the volume. The Convex backend has not been exercised against a
deployed instance: test one seat end to end before relying on it.

### c. Docker address pools (more than ~30 student networks)
```sh
infra/setup-docker-address-pools.sh --dry-run     # shows the merged daemon.json and checks overlap with local routes
sudo infra/setup-docker-address-pools.sh          # merges (keeps "runtimes": runsc), validates, restarts dockerd, restores the backup if docker does not return
infra/check-address-pools.sh 120                  # creates and removes 120 throwaway networks
```
**Downtime:** this first restart restarts every container for 10-30 s (later restarts do not: it sets `live-restore`). Do it when no
class is running; the api then reconciles. **Rollback:** the script keeps a timestamped backup next to daemon.json
(`~/daemon.json.backup` is yours): `cp` it back and `systemctl restart docker`. Re-run `infra/egress-lockdown.sh` afterwards if you
had applied it (the systemd unit does that for you once enabled).

### d. Egress firewall, with a timed automatic rollback
The rules only touch traffic from `rfyws*` bridges, not SSH, Caddy or compose, but apply them with a safety timer anyway. The timer
removes the rules by itself unless you cancel it after the probe passes:
```sh
systemd-run --unit rfy-egress-rollback --on-active=10m /opt/rarefyu-labs/infra/egress-lockdown.sh --remove   # starts the 10-minute countdown
sudo infra/egress-lockdown.sh                                                                                 # apply (idempotent)
sudo EXPECT_EGRESS_LOCKDOWN=1 RUNTIME=runsc images/base-lab/verify.sh                                         # the EGRESS section must be all PASS
sudo infra/preclass-check.sh --probe                                                                          # public HTTPS ok; 169.254.169.254 and the host blocked
# also from a real workspace: npm i left-pad, pip install six, git clone https://github.com/..., one agent turn
systemctl stop rfy-egress-rollback.timer                                                                      # ONLY after everything passed: this cancels the rollback
install -m 0644 infra/egress-lockdown.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable --now egress-lockdown
```
(If systemd-run is unavailable: `nohup bash -c 'sleep 600; /opt/rarefyu-labs/infra/egress-lockdown.sh --remove' >/dev/null 2>&1 & echo $!`
and `kill <that pid>` instead of stopping the timer.) **Rollback by hand:** `sudo infra/egress-lockdown.sh --remove`. Leftovers to
confirm gone after the timer is cancelled: `systemctl list-timers | grep rfy-egress` empty, `systemctl status rfy-egress-rollback.service` not found.
Confirm `ufw status` is active with only 22/80/443, and the API is bound to `127.0.0.1:3000` (`ss -ltn`).

### e. Docker socket proxy cutover
Already part of the compose file (step b): `docker-proxy` is the only holder of `docker.sock`; the api talks to it. Verify:
```sh
for c in $(docker ps -q); do docker inspect -f '{{.Name}}: {{range .Mounts}}{{.Source}} {{end}}' "$c"; done | grep docker.sock   # exactly one line: the proxy
docker compose --env-file .env -f infra/compose.yaml exec api ls /var/run/docker.sock            # No such file
docker compose --env-file .env -f infra/compose.yaml exec api docker run --rm --privileged "$LAB_IMAGE" true   # must be refused (docker-proxy: ...)
docker compose --env-file .env -f infra/compose.yaml logs --tail 20 docker-proxy                 # one JSON line per denial, never bodies
```
`DOCKER_RUNTIME` must equal the runtime name in daemon.json (`runsc`). **Rollback:** see "Docker socket proxy / Rollback" in
`vps-deploy-notes.md` (put the socket mount back on the api, remove `DOCKER_HOST`). Not verified without the real VPS: the proxy
with the real `runsc` runtime string and compose volume permissions; the first workspace create after deploy is that test.

### f. Optional: grading and a separate preview origin (both default OFF)
- **Grading** (`GRADING_ENABLED=1`): three things must agree: the `.env` switch, the rebuilt docker-proxy (it carries the sandbox rules),
  and the `@grade` 503 block **removed** from `infra/Caddyfile` plus `--force-recreate caddy`. Steps and the integrity caveat
  (a student's code can forge a verdict; it is practice feedback, not a record) are in `vps-deploy-notes.md` "Lesson grading".
  `preclass-check.sh` reports inconsistent combinations. Rollback: `GRADING_ENABLED=0`, restore the block, recreate caddy.
- **Preview origin** (`PREVIEW_ORIGIN_TEMPLATE`): needs a domain decision first. **Recommended: a separate registrable domain**
  (e.g. `rfy-preview.example`, not a sibling of the lab's domain), because previews on a sibling subdomain can set cookies for
  the lab ("cookie tossing"; the `__Host-` cookie blocks most but not all of it). It also needs `PUBLIC_ORIGINS`, the Caddy block in
  `infra/preview-origin.d/`, wildcard DNS and a Cloudflare certificate that covers it: `vps-deploy-notes.md` "Separate preview origin".
  If you skip it, previews stay on the lab origin under a CSP sandbox, which is fine for a first class. Rollback: empty the variable, recreate api and caddy.

### g. Class-sized values (replace the 3 / 384m smoke-test numbers)
Edit `.env`, then `docker compose --env-file .env -f infra/compose.yaml up -d api` **between classes** (it restarts the api).

| Setting | Value | Why |
|---|---|---|
| `MAX_WORKSPACES_GLOBAL` | **60** (80% of the last passing load-test stage) | `capacity.md`; never above what the load test passed |
| `MAX_WORKSPACES_PER_IP` | **80** | the whole class sits behind one school NAT IP; 3 locks out student 4 |
| `WORKSPACE_MEMORY` / `WORKSPACE_CPUS` | `2g` / `1` **only on a box that holds 60 x 2 GB (about 128 GB RAM)** | these are per-workspace ceilings, not reservations |
| same, on 64 GB / 16 vCPU | `1g` / `1` | 60 x 1 GB plus the host and control plane; confirm with the load test |
| same, on 32 GB / 8 vCPU | `512m` / `1`, and a cap near 40 | idle workspaces hibernate, but `--cpu` worst case does not |
| `SEAT_TTL_MIN` / `SEAT_CODE_TTL_MIN` | 480 / 1440 | issue the codes on the class day; a code issued days earlier is already expired |
| Disk, 200 GB box | defaults (`WORKSPACE_DISK_SOFT_MB=2048`, `DISK_MIN_FREE_GB=5`, `DISK_CRITICAL_FREE_GB=2`) | quota is a runaway guard; typical students use under 100 MB |
| Disk, the current 19 GB VPS | `WORKSPACE_DISK_SOFT_MB=200 DISK_MIN_FREE_GB=3 DISK_CRITICAL_FREE_GB=1.5` and **about 30 workspaces** | 1 vCPU / 1 GB / 19 GB cannot host a class: smoke test only |

`DISK_FREE_PATH` (default `/data/snapshots`) must be on the same filesystem as `/var/lib/docker`. The check script compares
cap x memory with RAM and cap x soft quota with free disk and warns.

### h. The load test (#46) is the gate
```sh
MAX_WORKSPACES_GLOBAL=200 MAX_WORKSPACES_PER_IP=200 docker compose --env-file .env -f infra/compose.yaml up -d api
ADMIN_TOKEN=... bun scripts/loadtest.ts --base https://labs.example.com --stages 10,20,30,45,60 --hold 90 --cpu --cpus <vCPUs>
```
A stage passes when there are no failed students, create/terminal/preview p95 are within 20 s / 3 s / 20 s, at least 15% host memory
stays available and load average is at most 1.5 per CPU (`load-test.md`). **Gate: the 60-student stage must pass** (or set
`MAX_WORKSPACES_GLOBAL` to 80% of the last passing stage and tell the class the real number). Put the cap back in `.env`, `up -d api`,
then `docker ps -a --filter label=rfy.workspace` must be empty. Run it with the egress lockdown and proxy ON, as on class day.
Finish with `sudo infra/preclass-check.sh --probe | tee ~/preclass-after.txt`: **no FAIL** is the acceptance condition for #68.

### i. Class-day monitoring
- `watch -n5 'docker stats --no-stream | head -25; uptime; free -h; df -h /'` and `curl -s localhost:3000/metrics` (loopback only).
- `curl -s -H "Authorization: Bearer $ADMIN_TOKEN" https://HOST/api/admin/workspaces`: counts, disk state (`disk_low` guard), per-workspace usage.
- Proxy denials: `docker compose --env-file .env -f infra/compose.yaml logs -f docker-proxy | grep -i deny` (a denial is an API bug or an attack, never routine).
- 429 rates: `docker compose ... logs api | grep -c 'rate_limited'` per minute; a burst of `quota_ip` means `MAX_WORKSPACES_PER_IP` is too low, a stream of
  wrong-code claims from one IP means someone is guessing (`RATE_CLAIM_MISS_PER_MIN`).
- Avoid restarting the api mid-class (workspaces survive it; open terminals drop). Kill switch and seat revocation: `infra/RUNBOOK.md` section 2 and "Seat lifecycle" above.

### j. After the class
```sh
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"all":true}' https://HOST/api/admin/seats/revoke   # revokes every seat, destroys workspaces WITHOUT a snapshot
curl -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" 'https://HOST/api/playgrounds?pause=1'                                                   # destroy anything left and pause creation
docker ps -a --filter label=rfy.workspace; docker volume ls --filter label=rfy.workspace; docker network ls --filter label=rfy.workspace        # empty
```
1. Collect work first: student snapshots are `/data/snapshots/<workspace id>.tar.gz` (the workspace folder only, no keys), purged by age after **7 days**;
   copy them off before the box goes. Revocation takes no snapshot, so let seats expire normally if you want the work kept.
2. Keys: delete or rotate every OpenCode Go key with the provider (`/data/seats/seats.json` holds them in plaintext; the revoke call wipes the stored key, the provider is the real revocation). Then `shred -u /data/seats/seats.json` if the box lives on.
3. Rotate `ADMIN_TOKEN`, `PREVIEW_SECRET` and `BETTER_AUTH_SECRET` before any reuse of the box.
4. Take down the box (hourly billing; a stopped server still bills its disk) or shrink it.
5. If the box stays: `systemctl list-timers | grep rfy-egress` is empty, no `rfy-egress-rollback` unit remains, keep `egress-lockdown.service` enabled, and record the real capacity in `load-test.md`.

## Multi-day programs (one code for the whole program)

Three clocks decide how long a student keeps their workspace and files; for a program of N days all three must cover it:

| Setting (`.env`) | Default | For a 10-day program |
|---|---|---|
| `SEAT_CODE_TTL_MIN` | 1440 (24 h) | `20160` (14 days; max 60 days). Absolute from the day the code is issued: issue it on the first day. |
| `SEAT_TTL_MIN` | 480 (8 h) | `20160`. The workspace lives to the earlier of this (from first claim) and the code's expiry. |
| `SID_COOKIE_MAX_AGE_SEC` | 86400 (24 h) | `1296000` (15 days). The browser forgets the workspace after this and the student must re-enter the code (which resumes the SAME workspace; files kept). Set only when the cookie is issued (claim/create), no sliding renewal. |

Idle workspaces hibernate after 20 minutes and wake on use, keeping their files (home volume), so a student can leave and return
days later. Sessions survive API restarts. Budget disk: every student's home volume stays for the whole program (`WORKSPACE_DISK_SOFT_MB`
x students). Shorten or extend later with `POST /api/admin/seats/:id/expiry {"expiresInMin": N}`. When the code expires the work is
snapshotted and kept 7 days (`SNAPSHOT_RETENTION_DAYS`) for download: collect it then.
