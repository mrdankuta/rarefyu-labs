# VPS deploy notes (ailabs.rarefytech.com)

Verified 2026-11-23 on a Hetzner Cloud box (Ubuntu 24.04, 1 vCPU / 1 GB / 19 GB, "labtest"). This size is a smoke test only.

**Class-ready checklist:** run `sudo infra/preclass-check.sh [--probe]` on the box; the ordered procedure with rollbacks is `class-deploy.md` section 9; review findings and their status: [security-status.md](security-status.md).

1. `git ls-files -z | rsync -az --from0 --files-from=- ./ root@HOST:/opt/rarefyu-labs/`
2. `./infra/provision-vps.sh` (installs Docker + gVisor, builds the base image, verifies it under runsc: all checks passed).
3. Write `/opt/rarefyu-labs/.env` (ADMIN_TOKEN, PREVIEW_SECRET, BETTER_AUTH_SECRET, POSTGRES_PASSWORD, SITE_ADDRESS=ailabs.rarefytech.com, SEATS_REQUIRED=1, DRIVER=docker-gvisor).
4. `docker compose --env-file .env -f infra/compose.yaml up -d --build` (`--env-file` is required: compose looks for `.env` next to the compose file, in `infra/`).
5. Caddy obtained the Let's Encrypt certificate on first request. The DNS record is proxied through Cloudflare: SSL mode must be **Full** (not Flexible) or the HTTP-to-HTTPS redirect loops.
6. Add seats: `POST /api/admin/seats` with `Authorization: Bearer $ADMIN_TOKEN` and `{"seats":[{"label","key"}]}`.

Checked end to end: class code login, workspace container `HostConfig.Runtime=runsc`, terminal over wss, agent chip, change detection from inside the container.

Needs a bigger box for the class: 60 workspaces at 1 vCPU / 2 GB each do not fit on 1 vCPU / 1 GB. Size with the #46 load test.

Gotcha fixed: the web runtime image ships only `apps/web`, so server-side imports of editor packages 500. The lab page is `ssr = false`.

## Lab layout flag (Classic / Chat)

The lab page has a header toggle between Classic and Chat. Chat is the default on a student's first visit; the choice is then remembered in the browser (`localStorage` key `rfy_layout`). To fall back to Classic for everyone mid-class (the toggle is hidden and any stored Chat choice is ignored), set `PUBLIC_DEFAULT_LAYOUT=classic` in `/opt/rarefyu-labs/.env` and run `docker compose --env-file .env -f infra/compose.yaml up -d web`. It is read at runtime by the web container, so no rebuild is needed. Unset it, or set anything else, to restore the toggle. Only the value `classic` has an effect.

## Workspace DNS under gVisor (required)

Under `runsc`, Docker's embedded resolver (127.0.0.11) does not answer on the per-workspace network, so workspaces had IP egress but could not resolve any name: the agent hung on its first model call, and `npm`/`curl` would fail too. Found 2026-11-24 on the VPS. Fix: `infra/workspace-resolv.conf` (1.1.1.1, 9.9.9.9) is bind-mounted read-only over `/etc/resolv.conf` in each workspace. Set the HOST path in `.env`: `WORKSPACE_RESOLV_CONF=/opt/rarefyu-labs/infra/workspace-resolv.conf`, then `up -d api`. Workspaces created before this need recreating.

## Seat OpenCode config and terminal notes (2026-11-26)

- Default class model is `opencode-go/muse-spark-1.3-contributor` (`SEAT_DEFAULT_MODEL` overrides; set it in `.env` only if you want something else). Verify the plan's model list shows it: OpenCode only lists models the key's plan allows.
- Each seat's global OpenCode config sets `update: "disable"` (no "/update to install" nag; we pin the version) and `enabled_providers: ["opencode-go"]` (other providers are unusable even if a student connects one). OpenCode 2.4.1 has no supported per-model allowlist, so the model picker still shows every model the plan allows.
- The terminal pty follows the browser pane size (client sends `{"type":"resize","cols","rows"}` over the terminal websocket). Terminals used to be fixed at 80x24.
- Ctrl+P inside a terminal goes to the program (opencode's command palette); the lab's quick-open still works with focus elsewhere.
- A running OpenCode background service holds about 650 MB; the lab stops it after the key install and only warms the on-disk model catalog, so cold starts cost a few seconds, not 650 MB per workspace.

## Resizable and collapsible panels (both layouts)

Panels have draggable dividers in the 12px gaps (Classic: Learn | Explorer | editor | terminal; Chat: Learn | chat | preview, plus the left edge of the terminal and files drawers). Each divider is keyboard-operable (arrows ±16px, Shift ±64, Home/End, Enter collapses, double-click resets), and the Learn, Explorer, terminal and chat panels collapse to a 32px rail with a chevron. Sizes live in the browser (`localStorage` key `rfy_panes_v1`); a "Reset panels" button appears in the header while anything is customised. No server state or config. Dividers are hidden when the layout stacks (Classic below 1200px, Chat below 760px). The terminal follows its panel: dragging it wider gives the shell more columns.

## Lesson grading (sandboxed, #65) - OFF by default

"Submit for grade" runs the lesson's check script inside a throwaway container, never on the API host: runtime `runsc` (same as workspaces, `DRIVER=docker-gvisor`; the API refuses to grade if runsc is not registered), `--network none` (no bridge at all), read-only root, the student's files in a named volume mounted `:ro`, tmpfs scratch only, uid 1001, all caps dropped, no-new-privileges, 512 MB memory, 1 CPU, 128 pids, no log driver, killed on a 30 s timeout or at 64 KB of output, then removed. No docker socket, env or secrets enter it. The exact `docker` argv lives in one place, `apps/api/src/drivers/sandbox.ts` (names `rfy-grade-<16 hex>[-load|-run]`, label `rfy.sandbox=<id>`).

Per grade: one volume + a **loader** container (the only root container; no caps, no network, read-only rootfs, one mount; it writes the student's files and the track's check script into the volume through `lab-transfer put`) + the **runner** (the check). Student input is bounded before it gets near the loader: the snapshot skips `node_modules`/`.git`/build caches and refuses more than 300 files (`GRADING_MAX_FILES`), 10 MB (`GRADING_MAX_BYTES`), depth 12, or 90 s of reading; the loader enforces 5000 files / 25 MB per file / 100 MB total again. Paths with backslashes, `.`/`..` segments or over-long names never reach it. Too-big workspaces get a clear 400 `grading_input_too_large`, not a 503.

Fairness and limits: 2 sandboxes at a time (`GRADING_CONCURRENCY`), 50 waiting (`GRADING_QUEUE_MAX`, then 429 `grading_busy` with `Retry-After`), **one grade per workspace at a time** (429 `grading_in_progress`), 200 grades per workspace, and a client that disconnects while queued never starts a sandbox. Everything a grade creates is removed in a `finally`; a reaper also removes `rfy.sandbox` containers/volumes and stale `_grading` snapshot folders left by a crash, on API start (leftovers older than 30 s) and every 5 min (older than 10 min).

Verdicts: `passed`, `failed`, `timed_out` (hung or looping check; the student sees a clear message), `resource_limit` (memory, processes or output). Only the validated verdict (exit status plus up to 20 `FAIL:` lines of 300 chars) is recorded.

### Grading integrity: what the official record does NOT prove
Pass = the sandboxed check exits 0 with no `FAIL:` line, computed by the API from the exit status, never from student text: printing `PASS` achieves nothing, and student output can only add failures. **But the check runs the student's own code in the same container as the check script** (same uid, same pid namespace). Checks that execute student code and then grep what it prints (step 3 of demo-agent greps `bun test` output; step 2 greps what the student's server returns) can be satisfied by a student who prints or serves the expected text, and the lessons' checks are shallow on purpose (a test file with one trivial passing test passes step 3). The sandbox protects the platform, not the meaning of the grade. Treat the official record as a "completed the exercise" signal, not a certificate or a score that carries stakes. Records are also in API memory only: they are lost on an API restart. If grades ever become a credential, the checks must be rewritten to be tamper-resistant (run student code as a different uid/process whose output the check treats as untrusted data, deterministic hidden tests) and records must be persisted; the unchecked "check can be forged by student code" limit is accepted for now.

Not verified on this development machine: behaviour under real `runsc` (local tests use runc; the proxy contract test uses whatever runtime is installed). Run the smoke test below on the VPS after enabling.

### Turn it on in production (default stays off)
1. In `.env` set `GRADING_ENABLED=1` (optionally `GRADING_TIMEOUT_MS`, `GRADING_CONCURRENCY`, `GRADING_QUEUE_MAX`, `GRADING_MAX_FILES`, `GRADING_MAX_BYTES`). The sandbox uses `LAB_IMAGE`; do **not** set `GRADING_IMAGE` (the docker proxy only allows `LAB_IMAGE`). Do NOT set `GRADING_UNSAFE_LOCAL` (the compose does not forward it, and it is ignored under `NODE_ENV=production`).
2. Rebuild/restart the **docker-proxy** first (it must be the version that knows the sandbox shapes, below), then the api: `docker compose --env-file .env -f infra/compose.yaml up -d --build docker-proxy api`.
3. Remove the `@grade` block from `infra/Caddyfile` (the 503 for `/api/playgrounds/*/grade`) and `docker compose --env-file .env -f infra/compose.yaml up -d --force-recreate caddy`.
4. Smoke test: Submit for grade on step 1 of demo-agent gives an official FAIL with a hint; `docker ps -a --filter label=rfy.sandbox` and `docker volume ls --filter label=rfy.sandbox` are empty afterwards; `docker compose logs docker-proxy` shows no `deny` lines for `rfy-grade-*`.

To turn it off again, set `GRADING_ENABLED=0` (and restore the Caddy block). The in-lab "Check" button is unaffected: it runs in the student's own workspace.

### Through the docker proxy (#67)
`infra/docker-proxy/src/policy.ts` has a separate, narrowly scoped allow-list for exactly the calls `sandbox.ts` makes (section "GRADING SANDBOX"), keyed on the `rfy.sandbox` label and `rfy-grade-<16 hex>` names; workspace rules are unchanged. Volume create: that name, label exactly `rfy.sandbox=<id>`, local driver, no options. Loader create (`-load`): image `LAB_IMAGE`, **user 0:0 only here**, the fixed `lab-transfer put` command, network none, `CapDrop=[ALL]`, no-new-privileges, read-only rootfs, `/tmp` tmpfs, log driver none, memory/cpu/pids limits, exactly one bind: the grade volume writable. Runner create (`-run`): user `1001:1001`, the fixed command `bash /sandbox/check/check`, the 4 fixed env vars, network none, read-only rootfs, grade volume mounted `:ro` and nothing else, nofile/core ulimits only, log driver none, limits required. Then `start`, `wait`, `kill`, `attach` (hijack), `inspect`, `rm` and `volume rm/inspect` only on objects carrying `rfy.sandbox`, and lists only with a `label=rfy.sandbox` filter. A sandbox object is never reachable by `exec`/`logs`, and any deviation (extra mount, writable volume for the runner, root runner, host network, privileged, other image/command/label) is a 403. Tests: `infra/docker-proxy/test/sandbox.test.ts` (policy), `apps/api/tests/sandbox.docker-proxy.test.ts` (real engine through the proxy).

## Workspaces are created in one place only (security hardening #56/#58)

Only `POST /api/playgrounds` creates a workspace, and it enforces the seat, the pause switch, `MAX_WORKSPACES_GLOBAL`
and `MAX_WORKSPACES_PER_IP` (the guided-session route enforces the same pause and caps). The terminal websocket, file,
preview and agent routes only *resume* an existing workspace: an unknown or destroyed id is "not found" and nothing is
created, and the owner check fails closed. A workspace is reachable only while its record exists, is not destroyed,
belongs to the caller, and its seat is still valid. Pausing creation (`POST /api/admin/creation`) stops new workspaces and the waking of hibernated ones (HTTP 503 on the
terminal websocket, agent routes and preview start) but does not cut off students whose workspace is already running;
the kill switch is the tool that destroys everything.
A seat removed in the seat store behind the API's back is noticed within ~5 s and its workspace is destroyed.
No deploy change needed. The web client already creates through the creation route and then connects.

## Network egress lockdown (security hardening #56/#61)

Goal: a workspace reaches DNS and the PUBLIC internet (model provider, npm/pip, git hosts) and nothing else: not the cloud metadata address, not private/CGNAT ranges, not the host, not other workspaces.

### Topology (why the API bind change is safe)

`api` and `caddy` both use `network_mode: host`; Caddy proxies to `127.0.0.1:3000` (api) and `127.0.0.1:3001` (web, host network but bound to loopback by `HOST=127.0.0.1` since #71). So the API now listens on `API_HOST` (default `127.0.0.1`, also pinned in `infra/compose.yaml`) and Caddy still reaches it over loopback. Nothing is published for the api. Local dev and Playwright are unchanged: Vite already proxies to `127.0.0.1`. Set `API_HOST=0.0.0.0` only if you deliberately run the api in a non-host container. Check after deploy: `ss -ltnp | grep :3000` must show `127.0.0.1:3000`, and `curl http://<public-ip>:3000` must fail.

### What is on which network

- `api`, `caddy`, `web`: host network. Caddy -> api over `127.0.0.1:3000`, -> web over `127.0.0.1:3001` (web listens on loopback only, `HOST=127.0.0.1`; it moved to the host network in #71 so the admin page can call the API on loopback).
- `postgres`: the compose bridge network (172.x), published on `127.0.0.1` only. api -> postgres goes through the published loopback port (docker-proxy / DNAT, source = the compose bridge gateway, which is inside Docker's default pool).
- Workspaces: one Docker network + container each. The API reaches a workspace by its container IP on its own bridge (host -> bridge, source = that bridge's gateway). Nothing is published.

A rule that matched on the Docker address pools (172.16/12, 192.168/16) would also match the compose network and the API's own access to workspaces (source = a gateway inside the pool), so it could cut off postgres/web. So the rules do NOT match subnets.

### The rules (`infra/egress-lockdown.sh`)

The Docker driver creates every workspace network with a dedicated bridge interface name, `rfyws` + 10 hex (`-o com.docker.network.bridge.name=`, `bridgeName()` in `apps/api/src/drivers/docker.ts`). Every rule matches that interface (`rfyws+`) and nothing else. Compose networks (`br-*`), `docker0`, host-network services (api, caddy), SSH and the public interface can never match, whichever address pools Docker uses; enlarging the pools (#64) needs no firewall change.

Own chains, hooked at position 1, so Docker's rules are untouched:

- `DOCKER-USER -> RFY-EGRESS` (traffic forwarded out of a workspace bridge): replies to flows started elsewhere RETURN; DNS to `RFY_DNS_SERVERS` (default 1.1.1.1 / 9.9.9.9, tcp+udp 53) RETURNs; DROP to another workspace bridge; DROP to `0/8, 10/8, 100.64/10, 127/8, 169.254/16 (metadata), 172.16/12, 192.0.0/24, 192.168/16, 198.18/15, 224/4, 240/4`. Everything else (the public internet) falls through to Docker's own rules.
- `INPUT -> RFY-INPUT` (workspace -> the host itself: loopback services, the bridge gateway, the public IP): replies to host-initiated flows (conntrack ESTABLISHED/RELATED, e.g. API -> workspace agent/preview) are allowed, everything else arriving on `rfyws+` is DROPPED. Traffic from the host to a workspace is OUTPUT/POSTROUTING and is not touched.
- IPv6: `ip6tables` chains drop all v6 forwarded from/to and input from `rfyws+`. Docker's default is IPv6 off for containers (keep `"ipv6": false` in daemon.json); the rules are defence in depth.

Workspaces created before this change sit on a `br-<hash>` bridge and are NOT covered. Apply prints a warning per such network (`docker network ls --filter label=rfy.workspace`); destroy and recreate them (or `docker compose down`/reconcile) after deploying the new API.

### Apply / verify / undo

```sh
infra/egress-lockdown.sh --check            # print rules, change nothing
infra/egress-lockdown-netns-test.sh         # behavioural test in a throwaway netns (no root, host firewall untouched)
sudo infra/egress-lockdown.sh               # apply (idempotent; warns about uncovered old workspace networks)
sudo EXPECT_EGRESS_LOCKDOWN=1 RUNTIME=runsc images/base-lab/verify.sh   # EGRESS section must be all PASS
sudo iptables -S RFY-EGRESS; sudo iptables -S RFY-INPUT
sudo infra/egress-lockdown.sh --remove      # undo completely (rollback)
```

Also from a real workspace: `npm i left-pad`, `pip install six`, `git clone https://github.com/...`, and an agent turn must still work.

### Boot persistence

`install -m 0644 infra/egress-lockdown.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable --now egress-lockdown`. It is `PartOf=docker.service`, so a Docker restart re-runs the script. (Docker only recreates its own chains; ours are separate and re-hooked on each run. The unit takes no pool configuration.) If you use `iptables-persistent`/`netfilter-persistent`, do not save these rules there; the unit owns them.

### Operator questions to confirm on the box

- Is `ufw` active (`ufw status`)? It also uses iptables; our rules sit in front of both ufw and Docker, but ufw's default INPUT policy still applies to non-workspace traffic.
- `iptables --version` should say `(nf_tables)` or `(legacy)`; Docker and this script must use the same backend (stock Ubuntu 24.04/Debian 12: nf_tables). Mixed backends hide rules from each other.
- Optional second layer: a Hetzner Cloud Firewall (inbound only 22/80/443) protects the host but does not stop workspace -> metadata/host traffic, which never leaves the box.
- IPv6: confirm `docker info` shows no IPv6 and `ip -6 addr show` for the bridges is empty.

### NOT covered

Anything the public internet allows (exfiltration to public hosts, abuse of allowed hosts, port scans of public IPs, mail/SSH to public servers); DNS tunnelling via 1.1.1.1/9.9.9.9; the Docker socket and API bearer endpoints (separate findings); host-network containers; rate limiting and bandwidth caps; Hetzner's own private networks if they use public-looking ranges (add to the deny list). Traffic between a workspace and the host's public IP is dropped by INPUT, but a workspace could still reach other tenants' services on the public internet by design.

## Admin and request hardening (#59)

- **Admin token**: `ADMIN_TOKEN` must be >= 24 chars and not the `.env.example` placeholder (anything starting `replace-with`). Otherwise `/api/admin/*` and the kill switch answer 503 `admin_disabled` and the API logs a warning at startup (never the token). Generate with `openssl rand -hex 32`.
- **Origin checks**: POST/PUT/PATCH/DELETE and every websocket upgrade that carry a browser `Origin` (or `Sec-Fetch-Site: cross-site`) not matching the lab get 403 `bad_origin`. An Origin is accepted when its host equals the request `Host` (Caddy's `reverse_proxy` preserves Host, so the production same-origin setup needs no config), when both are loopback (local dev, vite proxy keeps Host), or when listed in `PUBLIC_ORIGINS` (comma list, e.g. `https://ailabs.rarefytech.com`). An Origin must be a bare `http(s)://host[:port]`: userinfo, paths, other schemes and trailing dots never match, and `PUBLIC_ORIGINS` entries that are wildcards or not bare origins are ignored. Verified through the repo Caddyfile (Caddy keeps the browser's Host, so same-origin passes and a foreign Origin or websocket upgrade gets 403). Requests with no Origin (curl, server-side, Playwright requests) and the admin bearer token are exempt. Set `PUBLIC_ORIGINS` only if the lab is reached under a Host that differs from the browser-visible origin (an extra proxy that rewrites Host).
- **Preview isolation stopgap** (spec #56, ticket #60): a student's app is served from the lab's own origin, so every `/preview/*` response gets `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors 'self'` (no `allow-same-origin`), `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. The preview page therefore has an opaque origin: it cannot read lab cookies or storage, its requests to `/api` carry no lab cookies and cannot be read (no CORS), and it cannot touch the parent frame. The preview iframe drops `allow-same-origin` to match. The app's `Set-Cookie`/`Set-Cookie2`, `Clear-Site-Data`, its own CSP/frame/CORS headers are dropped; lab `Cookie`, `Authorization`, `Proxy-Authorization` and `x-session-key` are never forwarded to the app. The route refuses cross-site requests that carry a real foreign `Origin`, and `embed`/`object` framing; preview websockets (HMR) are authorised by the signed URL token and may send `Origin: null` (every other socket and every state-changing `/api` request still rejects `null`). Trade-offs for student apps, all consequences of the opaque origin: no cookies, `localStorage`/`sessionStorage`/IndexedDB or service workers inside the preview (they throw `SecurityError`); no top navigation; popups inherit the sandbox; nested iframes of the app itself are refused by `frame-ancestors`; the app's own fetch/XHR/WebSocket to its own paths work (the proxy answers CORS for the opaque origin with `*`, no credentials). The proxy's injected script gives such apps an in-memory stand-in for `localStorage`/`sessionStorage`/`document.cookie`, so they run but lose that data on reload; the agent rules tell the AI about this. Redirects (`Location`, `Refresh`) from the app are mapped back under `/preview/<token>/`; redirects to the lab or to non-web schemes are refused (502). The app is sent its own `Host`, not the lab's. If the injected script gets no answer to a reload (JSON, images, an app CSP), the lab re-signs and reloads the frame instead. Links opened in a new tab get the same sandbox, so a classmate's link cannot act as the viewer. The lab reloads the page in place by posting `rfy:reload` to a tiny listener the proxy adds to HTML responses. Cross-site *navigations* to a preview are allowed on purpose (the sandboxed page's own link clicks are cross-site too; the CSP is what protects the viewer). Ticket #66 (a separate preview origin) replaces the sandbox trade-off: previews will get normal storage again on their own origin, and this stopgap stays as a second layer.
- **Caddy and the preview iframe**: `infra/Caddyfile` sets `X-Frame-Options: DENY` on everything except `/preview/*` (Caddy's `header` replaces the upstream value, which blocked the lab's own preview iframe in production); the API's `SAMEORIGIN` + CSP reach the browser untouched there. The Caddy container only reads its Caddyfile at start, so after changing it run `docker compose --env-file .env -f infra/compose.yaml up -d --force-recreate caddy`. Regression check against a local stack: `infra/check-caddy-preview.sh <api-port> <web-port> <free-port>` (runs `caddy:2` in a container with the repo Caddyfile).
- **Readiness probes** never follow redirects. A 3xx answer counts as "ready" (a server is listening); its Location is never requested.
- **Session ids** are minted by the server. A client-chosen `rfy_sid` is ignored and replaced; the `x-session-key` header is honoured only with `ENFORCE_OWNERSHIP=0` (dev/tests). Never set `ENFORCE_OWNERSHIP=0` in production.

### Checking the existing `ADMIN_TOKEN` before you deploy #59 (without printing it)

Tokens set before #59 may be short. Anything under 24 characters, or starting with `replace-with`, now leaves the admin
routes disabled (503 `admin_disabled`), so check first. Run these on the box; they print a number, never the secret:

```sh
# length of the value the RUNNING api container actually has (must be >= 24)
docker compose -f infra/compose.yaml exec -T api sh -c 'printf %s "$ADMIN_TOKEN" | wc -c'
# 1 means it still starts with the placeholder, 0 is fine
docker compose -f infra/compose.yaml exec -T api sh -c 'printf %s "$ADMIN_TOKEN" | grep -ci "^replace-with"'
# same check on the .env file (a quoted value counts its quotes: subtract 2)
grep '^ADMIN_TOKEN=' .env | cut -d= -f2- | tr -d '\n' | wc -c
```

If it is too short: put `ADMIN_TOKEN=$(openssl rand -hex 32)` (64 chars) in `.env`, `docker compose -f infra/compose.yaml up -d api`,
and use the new value for `scripts/seats.ts` and the kill-switch curl. Nothing else depends on the old value, and a
too-short token never locks anyone out of the lab itself, only out of the operator routes until it is replaced.

## Dependency and image pinning (#56/#62)

`bun audit` before: 26 advisories (1 critical, 6 high, 12 moderate, 7 low). After: 7 (0 critical, 2 high, 2 moderate, 3 low).

Upgraded (version ranges raised, `bun.lock` regenerated): `hono` ^4.6 -> ^4.13.23 (resolves 4.13.23; fixes the `serveStatic`/`mount()`/RegExpRouter middleware-bypass advisories), `better-auth` ^1.1 -> ^1.7.29 (critical OAuth-state-as-magic-link and high OAuth-proxy account takeover), `drizzle-orm` ^0.36 -> ^0.45.4 (high SQL-identifier injection), `@sveltejs/kit` ^2.16 -> ^2.70.4, `vite` ^6.0 -> ^6.4.6. Overrides in the root `package.json`: `source-map-js` ^1.2.4 (high, event-loop DoS) and `@better-auth/core>zod` ^4.6.7. `apps/api/src/origin.ts` got one explicit parameter type, needed after the newer `@types/node`.

Remaining, and why it is acceptable:
- `@sveltejs/kit` high (form-data DoS in remote functions `form`): fixed only in kit 3.x (a major). We do not enable `kit.experimental.remoteFunctions` and have no `*.remote.ts` files, so the code is not reachable. Revisit with the kit 3 upgrade.
- `zod` high (memory exhaustion on oversized constrained collections): the 3.25.x line used by `apps/api` and `packages/lab-sdk` has no fix without moving to zod 4 (a breaking major). The only collection schemas are in `lab-sdk`, which parses author-supplied track YAML at load, not student or network input. Revisit with a zod 4 migration.
- `esbuild` <=0.24 (moderate, dev server reads), `cookie` 0.6 (low, via kit), `vite` dev-server advisories (low/moderate) and `launch-editor` (Windows only): build/dev-only tooling, never in the runtime images' request path. `convex` and `drizzle-kit` pull the old esbuild; no fixed range without a major.
- `@better-auth/drizzle-adapter` rate-limit race (low) is covered by the better-auth bump if a newer adapter resolves; otherwise Postgres-only low severity.

Installs: `apps/api`, `apps/web` and `images/lab-local` Dockerfiles use `bun install --frozen-lockfile` (a lockfile that does not match `package.json` now fails the build). `bun.lock` is the lockfile in use; `pnpm-lock.yaml` is stale and unused by any Dockerfile.

Pinned images (exact versions, no digests: tags of this form are immutable enough for a single-VPS class and stay readable; add `@sha256:` if you need bit-for-bit rebuilds). They match what runs on the VPS (checked: postgres 16.16, caddy v2.11.9, bun 1.4.5), so a redeploy changes no runtime version:
- `caddy:2.11.9-alpine` (was `2-alpine`), `postgres:16.16-alpine` (was `16-alpine`, same major 16: the data volume is unaffected).
- `oven/bun:1.4.5-slim` (api, web; `oven/bun:1.4.5` for lab-local build), `docker:27.5.1-cli`, `caddy:2.11.9` (lab-local), `node:22.23.5-bookworm-slim` (base-lab).
Bump deliberately and re-test. Before `up -d` on the VPS: `docker inspect` the running postgres and confirm it is 16.x.

### Database compatibility of the better-auth / drizzle bump (verified)

No migration and no operator step is needed. What was resolved before the bump was better-auth 1.7.5 + drizzle-orm 0.36.4 (the lockfile, not the `^1.1` / `^0.36` floor); after: 1.7.29 + 0.45.4. Tested against one Postgres 16 container, old and new code on the same database: both expect the identical table set (`user, session, account, verification, organization, member, invitation`), report the identical schema mismatch, and create/alter nothing. Nothing in the repo creates these tables (no migration, no `auth generate`), and `packages/auth/src/schema.ts` lacks columns better-auth needs (`user.emailVerified/image/updatedAt`, `session.token`, the `account` and `verification` tables), so `auth.api.getSession` fails with "Drizzle schema mismatch" on old and new alike. `resolveUser` (`apps/api/src/guided.ts`) catches that and returns no user, so the guided-session route answers 401 exactly as before. Real student sign-in is the class code (seats, JSON file or Convex), which never touches Postgres, so the deploy cannot affect sign-in, sessions or workspace creation. **Superseded by #71:** sign-in is now used (admin page), so the migration exists and IS an operator step: see "Admin sign-in and the admin page (#71)" below.

## Admin sign-in and the admin page (#71)

> The full operator runbook (first admin, grant/revoke, break-glass, Cloudflare, rate limits, what the dashboard shows) is **[admin-dashboard.md](admin-dashboard.md)** (#74).

Admins sign in at `/sign-in` with an ordinary account (email + password) and open `/admin` (an empty shell for now; the table, overview and actions are #72-#77, the full runbook is #74). Students keep using class codes and never need an account.

**What was wrong before.** The auth tables were never created anywhere (no migration, no `auth generate`) and the Drizzle schema lacked columns better-auth needs, so on a database made by the repo's code `getSession` failed with "Drizzle schema mismatch" (checked on a throwaway `postgres:16.16-alpine`). #71 completes the schema and adds an idempotent, additive migration.

**Operator step: migrate the database (once, before the first sign-in; safe to repeat).** The migration only runs `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS` (no drops, renames or rewrites), so the existing `infra_pgdata` volume and its data are untouched:

```sh
# 1. back up first (cheap insurance, the volume may hold data)
docker compose --env-file .env -f infra/compose.yaml exec postgres pg_dump -U labs labs > labs-before-71.sql
# 2. deploy the new images, then apply the migration from the api container
docker compose --env-file .env -f infra/compose.yaml up -d --build
docker compose --env-file .env -f infra/compose.yaml exec api bun packages/auth/src/migrate.ts     # prints: applied 0001_auth_and_guided.sql
# 3. check
docker compose --env-file .env -f infra/compose.yaml exec postgres psql -U labs -c '\dt'            # user, session, account, verification, organization, member, invitation, ...
```
Rollback: the migration adds objects only; nothing needs undoing, and the previous images simply ignore the extra tables and columns. Without the migration the API still runs: sign-in answers an error, `/admin` shows "unavailable", and class codes, workspaces and the legacy token routes are unaffected.

**`.env` values.**
- `BETTER_AUTH_URL` must be the public origin, `https://ailabs.rarefytech.com` (it sets the session cookie's `Secure` flag; the compose default `http://localhost` is wrong in production). `BETTER_AUTH_SECRET` is already required.
- `ADMIN_EMAILS` (optional): comma list of emails that count as admins. Exact match, case-insensitive; no wildcards or domains.
- `web` now runs on the host network, bound to `127.0.0.1:3001` (`HOST` and `PORT` in `infra/compose.yaml`); after `up -d` check `ss -ltnp | grep :3001` shows `127.0.0.1:3001` only (`preclass-check.sh` also fails on a public bind).

**Who is an admin.** A signed-in user whose `role` is `admin`, OR whose email is in `ADMIN_EMAILS` **and whose email is verified**. Nothing in this stack sends verification mail, and a self-registered address proves nothing, so the allowlist alone would let whoever registers an allowlisted address first become admin. "Verified" therefore means the operator vouched for the account. Role and verification are read from the database on every request (no cookie cache), so revoking takes effect on the very next request.

**Sign-up is CLOSED by default** (decision in the #71 review). `ENABLE_SIGNUP` unset/empty: `/api/auth/sign-up/*` is refused and `/sign-in` shows no "Create one" link. An open sign-up on a public lab would let anyone mint accounts (and a real account can create guided sessions, i.e. containers, and probe the auth endpoints). Students never need an account. Create the first admin from the box, no sign-up needed:

```sh
# the password comes from the environment, never argv; 10-128 chars
docker compose --env-file .env -f infra/compose.yaml exec -e ADMIN_PASSWORD='choose-a-long-passphrase' api bun packages/auth/src/create-admin.ts you@example.com "Your Name"
# prints: created admin you@example.com   (re-running updates role=admin, email verified, and resets the password)
# demote: docker compose ... exec postgres psql -U labs -c "UPDATE \"user\" SET role = 'user' WHERE email = 'you@example.com';"  (and remove it from ADMIN_EMAILS, then `up -d api`)
```
Set `ENABLE_SIGNUP=1` only on a trusted/local network (the Playwright admin-gate spec needs it). Cohorts (organizations, whose owners count as instructors for the teach console) can be created by admins only: a member can no longer promote themselves with `/api/auth/organization/create` (found in review, fixed). Sign-up can never set `role` or `emailVerified`, and changing the email address is disabled, so an account cannot move itself onto an allowlisted address. A locked-out operator needs only shell access: the script above works with no admin session.

**Tokens.** `ADMIN_TOKEN` still works on the script routes (`/api/admin/*`, kill switch) and is recorded in the audit trail as actor `token`; the dashboard (`/admin`, `/api/dash/*`) never accepts it. The teach console routes now need an org owner or an admin session. Failed sign-ins are rate limited per client IP (`RATE_AUTH_FAIL_BURST` / `RATE_AUTH_FAIL_PER_MIN`, default 10 burst, 6/min) AND per account email from any IP (`RATE_AUTH_FAIL_ACCOUNT_*`, 20 burst, 12/min, so distributed guessing at one admin is capped); sign-ups `RATE_AUTH_SIGNUP_*` (10 burst, 3/min). Trade-off: a determined attacker who sustains more than 12 wrong guesses a minute at one admin's email (or from a shared school NAT IP, more than 6/min) can keep that admin's sign-in answering 429; class codes, workspaces and already signed-in sessions are unaffected. Break-glass: the buckets live in API memory, so `docker compose ... restart api` clears them, and the operator needs no sign-in to run `create-admin.ts`. Password policy: 10-128 characters, scrypt hashing (better-auth), the cookie is `HttpOnly; SameSite=Lax; Path=/` with no Domain and `Secure` when `BETTER_AUTH_URL` is https; it is `better-auth.session_token` (`__Secure-` prefixed under https), which does not collide with the `__Host-rfy_sid` workspace cookie of #66, and `/admin`, `/sign-in`, `/api/auth/*`, `/api/admin/*`, `/api/dash/*` answer `Cache-Control: no-store`.

**web on the host network (review notes).** The admin page's server-side gate must call the API at `127.0.0.1:3000`, which a bridge-network container cannot reach (the API deliberately does not listen on the bridge), hence `network_mode: host` with `HOST=127.0.0.1 PORT=3001` (verified: the image listens on loopback only). Downside: a compromised web process now shares the host's loopback with the API (:3000), Postgres (:5432, default password unless `POSTGRES_PASSWORD` is set) and Caddy's admin endpoint (:2019). Mitigations in this change: Caddy's admin API is switched off in `infra/Caddyfile` (`admin off`; operators use `--force-recreate caddy`, never `caddy reload`), and the web container drops all capabilities and runs with `no-new-privileges` and a read-only root. The docker socket is not reachable from web (it lives only in `docker-proxy`, which has no network, and the shared socket volume is mounted into api only); the #61 egress rules match only the workspace (`rfyws*`) bridges and are unaffected. Less invasive alternative if this ever worries you: keep web on the bridge and let Caddy do the check (`forward_auth` to `/api/dash/me` for `/admin*`), at the price of two places that know who an admin is. Rollback: restore the old `ports: ["127.0.0.1:3001:3000"]` + `PORT: "3000"` block (and drop `network_mode`/`HOST`/`API_ORIGIN`); `/admin` then answers "unavailable" (the page cannot reach the API) while everything else is unchanged.

**Not verified without the real VPS:** the migration against the live volume, the `Secure` cookie through Cloudflare + Caddy, and web on the host network.

### The workspace table (#72)

`/admin` shows every workspace, polled from `GET /api/dash/workspaces` (admin session only; the legacy token gets 401 there). Every row is built field by field: id, status, owner, seat label, lesson/lab, age, time to expiry, idle, last activity, lost reason, preview and agent flags. Owner is the user's email, or for anonymous and class-seat owners a short hash (`anon·1a2b3c4d`) that tells them apart without exposing the IP or cookie. Seat codes, model keys, full owner keys and tab layouts are never in a response; `apps/api/tests/admin-workspaces.test.ts` plants them on a record and fails if any appears.

- **Ended workspaces** (`include=ended`) are kept in API memory only, newest 200, oldest evicted first. They vanish when the API restarts or redeploys: this is a "what just happened" view, not history.
- **Cost on the 1 vCPU box:** one pass over in-memory records per poll, the seat listing cached 15 s and owner emails cached 60 s (one batched query to the auth database), no docker calls. The page polls every 5 s, pauses while the tab is hidden, and backs off to 60 s after errors. Pages are capped at 200 rows (the page asks for 50).
- The "Seen" column (P, A) is two cheap signals, not probes: P = a preview was seen starting or ready within the last 5 minutes; A = this API has started an agent server for an active workspace. Sleeping and ended workspaces show neither.
- The owner handle (`anon·1a2b3c4d`) is an HMAC under a per-process secret, so it cannot be brute-forced back to an IP; it changes when the API restarts. Every student-controlled string in a row (lab id, lesson, lost reason, seat label) is cut at 120 characters.
- `/admin` is served with a strict Content-Security-Policy (same-origin scripts plus the page's two inline bootstraps by hash, no eval, no framing, connections to the same origin only); `apps/web/src/lib/admin-csp.ts`. There is no export or download of the table.
- Two tabs polling at the same moment share one email query and one seat listing; a failing auth database or seat backend is not retried on every poll. Measured on a dev machine with 60 live and 200 ended workspaces: about 1.2 ms of CPU and a 85 KB body per request at 200 rows (the page asks for 50: about 21 KB).


## Capacity: client IP, rate limits, disk, address pools (security hardening #56/#64)

Full detail: `docs/labs-platform/capacity.md`. Summary:

- **Real client IP.** Cloudflare -> Caddy -> API (127.0.0.1). Caddy trusts forwarded headers only from the Cloudflare ranges in `infra/cloudflare-ips.caddy`, reads `CF-Connecting-IP` from them, and sets `X-Real-Client-IP`; the API trusts only that header, only from a loopback peer. Refresh the ranges with `infra/refresh-cloudflare-ips.sh` (`--check` to compare), review the diff, then `docker compose --env-file .env -f infra/compose.yaml up -d caddy`. Proof: `infra/check-client-ip.sh`. Per-IP caps now count the real student IP.
- **Rate limits** (token buckets, env `RATE_<NAME>_BURST` / `_PER_MIN`, 429 `rate_limited` + `Retry-After`): create 150 burst / 90 per min per IP and 6 / 6 per session; claims 300 / 200 per IP, 15 / 15 per (IP, code), wrong codes 120 / 30 per IP; admin failures 20 / 10 per IP. Admin routes (`/api/dash/*`, `/api/admin/*`, `/api/auth/*`) have their own buckets, in the API because stock Caddy has no rate limit: table in [admin-dashboard.md](admin-dashboard.md) section 5. Sized so 60 students behind ONE school NAT can all claim in the same minute (one POST each, ~2.5x retry headroom) while a guesser is held to 30 wrong codes a minute.
- **Disk.** Soft, API-enforced: `WORKSPACE_DISK_SOFT_MB` (2048) flags a workspace (uploads/saves refused, notice), soft x `WORKSPACE_DISK_HARD_FACTOR` (2) stops it. Host guard: new workspaces get 503 `disk_low` under `DISK_MIN_FREE_GB` (5) / `DISK_MIN_FREE_PCT` (8) free on `DISK_FREE_PATH` (set to a bind-mounted host path, e.g. `/data/snapshots`; the default is `SNAPSHOT_DIR` then `/`); under `DISK_CRITICAL_FREE_GB` (2) the biggest workspace is stopped. `GET /api/admin/workspaces` lists it. Not a filesystem quota (ext4 + overlay2): xfs `pquota` is the later hard option.
- **Address pools.** `infra/docker-daemon.json` (10.200.0.0/15, /24 each = 512 networks), applied by `infra/setup-docker-address-pools.sh` (idempotent; the first restart restarts containers, so do it outside class; sets `live-restore`). Check: `infra/check-address-pools.sh 120`. The #61 firewall matches only `rfyws+` bridges, so no firewall change is needed.
- **Suggested class-day values** (set in the VPS `.env`, ticket #68): `MAX_WORKSPACES_GLOBAL` = 80% of the last passing load-test stage (about 60 for 60 students on a right-sized box), `MAX_WORKSPACES_PER_IP=80` (the class shares one NAT IP), `WORKSPACE_MEMORY=2g` unless the load test says otherwise (60 x 2 GB needs a box with >= 128 GB; otherwise lower it to 1g and re-test). The 20 / 3 defaults are smoke-test values.

## Docker socket proxy (security hardening #56/#67)

The `api` container no longer mounts `/var/run/docker.sock`. A new compose service, `docker-proxy`, is the only holder of the socket and serves a filtered Docker API on a unix socket in the shared volume `docker-proxy-sock` (`/run/docker-proxy/docker.sock`). The api reaches it through `DOCKER_HOST=unix:///run/docker-proxy/docker.sock`; the driver still shells out to the `docker` CLI and is unchanged. A compromised API process can therefore only ask for what the Docker driver legitimately needs.

### Design choice
An off-the-shelf socket proxy (tecnativa style) filters by API section only and cannot look inside `POST /containers/create`, so a compromised API could still create a privileged or host-mounting container. So the proxy is a small purpose-built one in this repo (`infra/docker-proxy/`, Bun/TypeScript, built-ins only, no packages): it parses each request, validates the JSON body of create calls field by field, and forwards a canonical re-serialised request (never the client's raw bytes: even a create body is `JSON.stringify` of the validated object), so there is no parser differential to smuggle through. Create bodies are refused outright if any object has two keys that differ only in case or a non-ASCII key, because Docker's Go decoder matches keys case-insensitively (last wins) while the policy reads exact keys. It runs with `network_mode: none` (unix sockets only), read-only root fs, `cap_drop: ALL`, `no-new-privileges`, and the `oven/bun:1.4.5-slim` base already used by api/web.

### What is allowed (everything else is 403, never forwarded)
| Call | Rule |
|---|---|
| `HEAD/GET /_ping`, `GET /info`, `GET /version` | allowed (health, runtime check) |
| `POST /containers/create?name=rfy-<id>` | body must match the driver's shape exactly: image == `LAB_IMAGE`, `Cmd` = `sleep infinity`, user `1001:1001`, label exactly `rfy.workspace=<id>`, `Privileged` false, `Runtime` == `DOCKER_RUNTIME`, `NetworkMode` == its own `rfy-<id>`, binds only `rfy-<id>-home:/home/student` and (if set) `WORKSPACE_RESOLV_CONF:/etc/resolv.conf:ro`, `CapDrop=[ALL]`, no `CapAdd`, `SecurityOpt` only `no-new-privileges`, read-only rootfs, tmpfs only `/tmp`, memory/cpu/pids limits present and under the `PROXY_MAX_*` ceilings. No devices, no host pid/ipc/uts/userns/cgroupns, no cgroup parent, no published ports, no sysctls, no `Mounts`, no `VolumesFrom`. Any HostConfig/config field the proxy does not know must be empty/zero, so new Docker options are denied by default |
| `GET /containers/json`, `/volumes`, `/networks` | only with a `label=rfy.workspace` filter |
| `GET/DELETE /containers/{ref}`, `POST .../start`, `.../stop`, `.../wait`, `GET .../logs` | `ref` must be an `rfy-*` name or an id; the engine is asked, and an existing object must carry the label `rfy.workspace` (a name that does not exist is forwarded so the engine answers 404). An unlabelled container called `rfy-x` is refused |
| `POST /containers/{ref}/exec` | same `ref` rule; no `User`, no `Privileged`, no `Env` |
| `POST /exec/{id}/start`, `/resize`, `GET /exec/{id}/json` | only execs that belong to a workspace container; `start` may hijack the connection (HTTP Upgrade), nothing else may. The connection becomes a raw tunnel only after the engine answers `101`; any other answer (error, `Detach:true`) keeps it a filtered HTTP connection |
| `POST /networks/create` | name `rfy-<id>`, driver bridge, label, the only option is `com.docker.network.bridge.name=rfyws<10 hex>` (#61), not internal/attachable |
| `GET/DELETE /networks/{ref}` | `rfy-*` name or id; same label check as containers |
| `POST /volumes/create`, `GET/DELETE /volumes/{name}` | name `rfy-<id>-home`, local driver, label, **no driver options** (those can bind-mount host paths) ; GET/DELETE on an existing volume require the label |
| Grading sandbox (#65): `rfy-grade-<id>` volume, `-load`/`-run` creates, start/wait/kill/attach/inspect/rm, lists | see "Through the docker proxy (#67)" under Lesson grading; only for objects labelled `rfy.sandbox` |
| Everything else: image pull/build/load/list, commit, archive/cp, attach (except the sandbox), kill (except the sandbox), update, rename, stats, events, prune, swarm, plugins, secrets, system, exec on non-workspace containers, other volumes/networks | denied |

Availability: a request must arrive completely within 10 s, a connection idle for 120 s is dropped (hijacked terminals are exempt), and at most 256 client connections are held (extra ones are closed at once). Request framing is also strict: no `Transfer-Encoding`, duplicate or conflicting `Content-Length`, obsolete folding or bare-LF heads are rejected; paths with `..`, `//` or encoded slashes are rejected; only whitelisted query parameters survive.

Consequence: **the workspace image is never pulled or built through the proxy.** `LAB_IMAGE` must already exist on the box (`provision-vps.sh` builds it; the compose `LAB_IMAGE` for `docker-proxy` and `api` must be the same value).

### Config (`docker-proxy` service env)
`LAB_IMAGE`, `DOCKER_RUNTIME` (default `runsc`; use `runc` only on a dev box without gVisor), `WORKSPACE_RESOLV_CONF` (same value as the api's), `PROXY_MAX_MEMORY` (default `8g`), `PROXY_MAX_CPUS` (default `4`), `PROXY_MAX_PIDS` (default `4096`). The api's `WORKSPACE_MEMORY` / `WORKSPACE_CPUS` / `WORKSPACE_PIDS` must stay at or below those ceilings. `DOCKER_GID` (written by `provision-vps.sh`) now applies to `docker-proxy`, not `api`.

### Deploy order
1. `git pull`; confirm `.env` has `DOCKER_GID`, `LAB_IMAGE`, `WORKSPACE_RESOLV_CONF` as before.
2. `docker compose -f infra/compose.yaml build docker-proxy api` (the image is tiny; no packages are installed).
3. `docker compose -f infra/compose.yaml up -d docker-proxy` and wait for `healthy` (`docker compose -f infra/compose.yaml ps`).
4. `docker compose -f infra/compose.yaml up -d api` (it `depends_on` the proxy being healthy; this recreates the api without the socket mount). Running workspaces keep running; the new api re-adopts them through the proxy.
5. Smoke: open a workspace as a student (create, terminal, file upload/download, hibernate/wake, delete), then run the checks below.

### Verify the proxy is the only socket holder
```sh
# only docker-proxy should list the socket among its mounts
for c in $(docker ps -q); do
  docker inspect -f '{{.Name}}: {{range .Mounts}}{{.Source}} {{end}}' "$c"
done | grep docker.sock          # expect exactly one line: /infra-docker-proxy-1 (or similar)
docker compose -f infra/compose.yaml exec api ls /var/run/docker.sock   # expect: No such file
docker compose -f infra/compose.yaml exec api env | grep ^DOCKER_HOST   # unix:///run/docker-proxy/docker.sock
```

### Test a denied call (should print `docker-proxy: ...` and exit non-zero; nothing is created)
```sh
docker compose -f infra/compose.yaml exec api docker run -d --name rfy-probe --privileged "$LAB_IMAGE" sleep 60
docker compose -f infra/compose.yaml exec api docker run -d --name rfy-probe -v /:/host "$LAB_IMAGE" sleep 60
docker compose -f infra/compose.yaml exec api docker ps -a            # unfiltered listing is refused
docker ps -a --filter name=rfy-probe                                  # on the host: empty
docker compose -f infra/compose.yaml logs docker-proxy | tail         # one JSON line per denial (method, path, reason; never bodies)
```
Run these only from a shell you control; they are the same shapes the automated tests cover (`bun test infra/docker-proxy`, `apps/api/tests/driver.docker-proxy.test.ts`).

### Rollback
If workspaces cannot be created after the deploy, restore the old wiring in `infra/compose.yaml`: on `api` re-add `group_add: ["${DOCKER_GID:-999}"]` and the volume `/var/run/docker.sock:/var/run/docker.sock`, remove `DOCKER_HOST` and the `docker-proxy` dependency, then `docker compose -f infra/compose.yaml up -d api` (or `git revert` the #67 commits and redeploy). Stop the proxy afterwards with `docker compose -f infra/compose.yaml rm -sf docker-proxy`. While rolled back, the API process holds root-equivalent access to the host again; do it only to rescue a class in progress.

### Not covered / to confirm on the real VPS
- The proxy was exercised end to end on a dev machine with runc (full driver contract through the proxy, docker CLI 29 and the CLI 27.5.1 shipped in the api image). Not verified here: the `runsc` runtime string (`DOCKER_RUNTIME` must equal the runtime name registered in `/etc/docker/daemon.json`), and behaviour under the real compose volume permissions (the volume inherits `bun:bun` from the proxy image).
- Everything the API can touch is identified by the `rfy.workspace` label, looked up in the engine on every call for names and cached for immutable hex ids. Anything an operator creates by hand is out of reach unless they give it that label.
- A compromised API can still fill the proxy's connection cap with long-lived hijacked terminals on its own workspaces (they are exempt from idle timeouts). That is lab-availability only, not a boundary breach; restart `docker-proxy` to clear it.
- The proxy trusts the engine's `101` to mean "hijacked"; that is Docker's documented behaviour for exec start.
- The proxy buffers rather than back-pressures a slow reader on very large streams (zip/tar downloads); acceptable at class scale.


## Seat lifecycle (#56/#63)

- New env: `SEAT_CODE_TTL_MIN` (default 1440): how long a class code lives after issue, absolute. Not `SEAT_TTL_MIN` (workspace
  lifetime). Seats already in `seats.json` without an expiry get created + `SEAT_CODE_TTL_MIN` on first load (Convex rows: created + 24 h), so a seat issued more than a day ago is expired right after the deploy: re-issue or extend it first.
- With Convex, deploy the updated functions first (`bunx convex deploy`), then the API: it calls `seats:add` with new args and
  `seats:revoke` / `seats:setExpiry`.
- Admin: `DELETE /api/admin/seats/:id` now revokes (record kept, key wiped, workspace destroyed, idempotent) instead of deleting;
  `POST /api/admin/seats/revoke {batch|all}`; `POST /api/admin/seats/:id/expiry`. The listing shows `status`/`expiresAt`/`revokedAt`
  and masks codes (`AB••-••••`): save the codes printed when you issue them. Details in class-deploy.md.
- Reclaiming a code on another device logs out the previous one (HTTP, sockets, previews). Expect "opened on another device" if a
  student shares a code: that is intended.

## Separate preview origin (security hardening #56/#66) - OFF by default

What it fixes: since #60 a student's app is served from the lab's own origin under a CSP `sandbox` (opaque origin). That keeps it away from the lab, but the app loses cookies, `localStorage`, IndexedDB and service workers (an in-memory stand-in is injected). This gives previews their own origin so the **browser** isolates them and apps get normal storage again. The #60 sandbox stays: it is what runs in the default (off) mode and in "shared" mode below.

### Modes (one variable: `PREVIEW_ORIGIN_TEMPLATE` in `.env`)

| Template | Mode | Storage | Sandbox |
|---|---|---|---|
| empty (default) | off: `/preview/<token>/` on the lab origin | in-memory stand-in | CSP sandbox (#60) |
| `https://preview.example.com` | shared: one preview origin for everyone | in-memory stand-in (all students share the origin, so it must stay opaque) | CSP sandbox, plus the origin wall to the lab |
| `https://p-{label}.example.com` | **per-workspace**: one origin per workspace | real (cookies, localStorage, IndexedDB, service workers) | none on the page (the origin is the wall); the iframe gets `allow-same-origin` |

`{label}` is a stable 128-bit HMAC of the workspace id (keyed by `PREVIEW_SECRET`), so a workspace keeps the same origin, and its storage, across the 30-minute token refresh, two workspaces never share one, and the label reveals nothing. The signed token (#60) is unchanged and is still the credential: it stays in the path (`/preview/<token>/...`), keeps its expiry, port and seat-generation checks, and in per-workspace mode must belong to the workspace the host label names. The template must be a bare `http(s)://host[:port]` origin with at most one `{label}` inside the first label; anything else stops the API at boot. Rotating `PREVIEW_SECRET` changes every label (and so every preview origin's storage).

### Which domain? (read this first: cookie tossing)

Tested in a real browser over TLS with two same-site origins (`e2e/tests/preview-origin-attack.spec.ts`). A student's page on `p-<label>.rarefytech.com` can run `document.cookie = "name=value; Domain=rarefytech.com; Path=/api"` from JavaScript. The browser accepts it, and then **every** host under `rarefytech.com` receives that cookie, including `ailabs.rarefytech.com` and every other rarefytech.com site. The proxy's removal of `Domain=` only covers `Set-Cookie` *headers* the app sends; it cannot see `document.cookie`. Before the fix in this branch that locked a victim out of their own workspace (403) and let an attacker push their own session id onto a victim (session fixation: the victim then works inside a workspace the attacker owns). Consequences by choice of domain:

- **The lab's own session cookie is now safe on any domain**: with a preview origin configured and the request on https, the lab issues and reads only `__Host-rfy_sid` (`Secure`, `Path=/`, never a `Domain`). Browsers refuse to set or overwrite a `__Host-` cookie from another host or with a `Domain`, and a plain `rfy_sid` is not an identity in this mode. This relies on the lab being reached over https with `X-Forwarded-Proto: https` (Caddy sets it; **Cloudflare SSL mode must be Full or Full (strict), never Flexible**, otherwise the cookie falls back to the plain name). Existing logins end when you turn this on (the cookie name changes): enable it between classes; students with a class code just enter it again (same workspace, same files), anonymous workspaces are not reachable by their old owner. The same applies once, in reverse, on rollback.
- **Other sites on the same registrable domain are NOT protected.** Anything on `*.rarefytech.com` that reads a cookie by name (a marketing site, another app, a login) can be shadowed, fixated or deleted by a student's preview page, and cookie-jar flooding from a preview can evict other cookies of the whole domain. The lab cannot fix that from its side.
- **Previews of different workspaces are same-site with each other** whatever domain you pick (a per-workspace origin is a *different origin*, not a different *site*). A student can toss a cookie onto a classmate's preview origin, but only a classmate who opens that student's preview link, and only their app's cookies are affected, never the lab's. `localStorage` and IndexedDB are per origin and untouched.

**Recommendation: give previews their own registrable domain** (option 2 below, e.g. `p-{label}.rfy-preview.<something>`, a different domain that you own, added to Cloudflare as a free zone). Then the lab and every other rarefytech.com site are cross-site to previews: no cookie can be tossed onto them, SameSite blocks credentialed requests, the cookie jar is separate. Use `*.rarefytech.com` (option 1) only if you have checked that nothing else on `rarefytech.com` depends on cookies (or accept that residual). Trade-off of option 2: browsers treat the framed preview as third-party, so cookies set by the *student's app* can be blocked or partitioned (Safari blocks them in iframes; Chrome and Firefox partition them); `localStorage` and IndexedDB keep working per top-level site. "Open in new tab" gives the app its normal first-party storage.

### Options and what each needs (current Cloudflare FREE plan, lab at `ailabs.rarefytech.com`, proxied)

Free Universal SSL covers the apex and ONE level of wildcard, `rarefytech.com` + `*.rarefytech.com`. It does not cover `*.ailabs.rarefytech.com` (two levels below the apex).

1. **`https://p-{label}.rarefytech.com` (per-workspace, one level, same site as the lab).** Covered by the free Universal certificate. DNS: one proxied (orange) wildcard record `*.rarefytech.com` -> the VPS (A or CNAME). Specific records (`ailabs`, `www`, anything else already there) win over the wildcard. Isolation: different origin per workspace, so no cross-storage access between a preview and the lab or between previews. Same registrable domain as the lab = **same site**, so see the cookie-tossing section: the lab is protected by `__Host-rfy_sid`, other `*.rarefytech.com` sites are not. Also, a preview page's requests to the lab are "same-site", so the lab's SameSite=Lax cookie would ride along on GET/no-cors requests. The API therefore refuses, on the lab host, any request whose `Origin` is a preview origin and any same-site sub-resource request that is not the lab's own (403; verified in a real browser: `<img>`, `<script>`, fetch, XHR, form POST, websocket to the lab all fail), and the lab's state-changing and websocket Origin checks (#59) already reject a preview origin. A cross-origin read is blocked by the browser anyway (no CORS allowance is ever sent on the lab). Any `Domain=` in an app's `Set-Cookie` header is stripped, so header-set cookies stay host-only.
2. **A separate registrable domain (recommended)**, e.g. template `https://p-{label}.rfy-preview.example`. Strongest, because the browser treats it as cross-site to the lab (no cookie sharing at all, SameSite blocks everything, no wildcard-cookie risk against other sites you own). Needs owning another domain and adding it to Cloudflare as a (free) zone: its Universal SSL covers `rfy-preview.example` and `*.rfy-preview.example`. DNS: proxied wildcard `*` -> the VPS. `PREVIEW_SITE_ADDRESS=*.rfy-preview.example`, `PUBLIC_ORIGINS=https://ailabs.rarefytech.com`. Trade-off: see the recommendation above (third-party cookie handling of the framed app).
3. **`https://{label}.preview.ailabs.rarefytech.com`**: NOT possible on the free plan: the certificate does not cover two levels. Needs Cloudflare Advanced Certificate Manager (paid) or Cloudflare for SaaS custom hostnames. Works with this code unchanged; only the template and DNS differ.
4. **`https://preview.ailabs.rarefytech.com` (shared)**: same certificate problem as 3 (two levels). The single-level equivalent `https://preview.rarefytech.com` is covered by Universal SSL. Students then share one preview origin, so it keeps the CSP sandbox (no real storage); use it only if you want the origin wall without per-workspace labels.
5. DNS-only (grey cloud) wildcard + Caddy on-demand/DNS-challenge TLS: avoids Cloudflare certificate limits but exposes the VPS IP and drops Cloudflare's proxy protection and the trusted-proxy client IP path (#64). Not recommended.

### What the API/Caddy do

- Routing is by the request's `Host`. On a preview host ONLY `/preview/<token>/...` exists (HTTP and websocket/HMR); everything else (`/api`, `/ws/terminal`, `/lab`, `/`, `/healthz`, admin, uploads) is 404. On every other host `/preview/*` is 404. A bad, unsigned, expired or foreign token on a preview host is 404 (not 403).
- Preview host headers: `Content-Security-Policy: frame-ancestors <PUBLIC_ORIGINS>` (per-workspace mode; shared mode adds the #60 `sandbox` directive), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, no `X-Frame-Options` (it cannot allow a different origin; `frame-ancestors` does that job) and no CORS allowance (per-workspace). `PUBLIC_ORIGINS` is **required**: the API refuses to start with a preview origin and no (valid) `PUBLIC_ORIGINS`, because `frame-ancestors` would be `'none'` and every preview pane blank. Every preview response also carries `CDN-Cache-Control: no-store` so a CDN in front never keeps a student's dev files.
- Origin rule on the preview host: no `Origin`, or the page's own origin (shared mode also `null`). The lab origin, another workspace's origin or a stranger's are refused, HTTP and websocket.
- The app's `Set-Cookie` headers are kept in per-workspace mode with any `Domain=` removed (host-only); in the other modes they are dropped as before. The lab's session cookie is `__Host-rfy_sid` (see above), host-only on the lab host, so the browser never sends it to a preview host, and the API additionally strips `Cookie`/`Authorization` before forwarding to the app (#60). Apps are still served under `/preview/<token>/`: the host owns the workspace, but the path prefix stays, so apps must keep using **relative URLs** exactly as in the default mode (an absolute `/assets/x.js` or a dev server with the default base, such as a stock Vite dev server, 404s on the preview host just as it did on the lab). Verified for a static site, a classic script, CSS, downloads, localStorage and a websocket; a root-serving design (token in a cookie instead of the path) was judged out of scope here.
- In per-workspace mode the injected page script no longer installs the in-memory storage stand-in (real storage works); it still carries the reload/scroll hand-off. New workspaces get an `AGENTS.md` that says storage works; workspaces created earlier keep the old wording.
- The preview endpoints (`GET /api/playgrounds/:id/preview`, `POST .../preview/ensure`) report `isolation: "off" | "shared" | "origin"`; the lab page builds the iframe from the API's absolute URL, uses `allow-same-origin` only for `origin`, never `allow-top-navigation`, and only accepts the page's messages from the exact preview origin.

### Operator steps (per-workspace; `<PD>` = the preview domain, `rfy-preview.example` for option 2 or `rarefytech.com` for option 1)

1. **Cloudflare, once (dashboard, not done by the repo).**
   - DNS: on the zone of `<PD>` add a **proxied (orange cloud)** record named `*` -> the VPS (same target as `ailabs`). Option 2 first needs the new domain added to Cloudflare as a zone and its nameservers switched. Keep the apex/other records as they are.
   - SSL/TLS > Overview: mode **Full** or **Full (strict)** on BOTH zones. Never Flexible: the lab would stop seeing https and fall back to the weak plain `rfy_sid` cookie name.
   - SSL/TLS > Edge Certificates: confirm `*.<PD>` is on the Universal certificate (free; covers the apex and one wildcard level, so `p-<label>.<PD>` is fine, a name two levels down would not be).
   - Network: WebSockets **On** (default on every plan; HMR/live-reload sockets need it).
   - For the preview hostnames (Rules > Configuration Rules, hostname `*.<PD>`): turn **off** Rocket Loader, Auto Minify, Email Obfuscation, Cloudflare Web Analytics injection and Browser Integrity Check, and exclude them from Under Attack / Bot Fight challenges: a JS challenge or injected script inside a cross-origin iframe breaks the student's page. Caching: the API already sends `CDN-Cache-Control: no-store`; no cache rule needed, but a "Bypass cache" rule for `*.<PD>` is a harmless second layer.
2. **Origin TLS.** The lab block uses Caddy's automatic certificate; Caddy cannot get a public certificate for a wildcard without a DNS-challenge plugin (not installed, no new packages), so choose:
   - **Full** (not strict): leave `PREVIEW_TLS=internal`. Caddy serves a self-signed certificate for the preview host; Cloudflare accepts it in Full but does not validate it.
   - **Full (strict)**: create a Cloudflare **Origin CA** certificate for `*.<PD>` (+ apex) in SSL/TLS > Origin Server, save it as `infra/preview-origin/origin.pem` and `origin.key` on the VPS (mounted at `/etc/caddy/preview-origin`; keep the key out of git) and set `PREVIEW_TLS=/etc/caddy/preview-origin/origin.pem /etc/caddy/preview-origin/origin.key`. SSL mode is per zone: for option 2, the preview zone can be strict while the lab zone stays as it is.
   Caddy on-demand TLS is not needed (and must not be enabled) because Cloudflare terminates the browser's TLS.
3. `.env` on the VPS:
   ```
   PREVIEW_ORIGIN_TEMPLATE=https://p-{label}.<PD>
   PUBLIC_ORIGINS=https://ailabs.rarefytech.com
   PREVIEW_SITE_ADDRESS=*.<PD>
   PREVIEW_TLS=internal
   ```
4. Caddy block: `cp infra/preview-origin.caddy.example infra/preview-origin.d/preview.caddy` (the Caddyfile already imports `preview-origin.d/*.caddy`; with no file it changes nothing).
5. Do it **between classes** (everyone's session cookie changes name). Recreate (a restart does not re-read `.env`): `docker compose --env-file .env -f infra/compose.yaml up -d --force-recreate caddy api`. The API refuses to start with a bad template or without `PUBLIC_ORIGINS`; Caddy refuses a bad Caddyfile (`docker compose ... logs caddy`).
6. **Test on the live box** (a normal browser, signed in with a test class code):
   1. Open a lab workspace and start a web app. The Preview iframe loads from `https://p-<32 hex>.<PD>/preview/<token>/` (devtools > Elements: iframe `sandbox` has `allow-same-origin`, no `allow-top-navigation`). Edit the page via the agent or a file and reload the pane: it refreshes and keeps the scroll position.
   2. Devtools > Application > Cookies on the lab host: there is `__Host-rfy_sid` (Secure, HttpOnly, no Domain) and no plain `rfy_sid`. On the preview origin: none of the lab's cookies.
   3. Storage works: in the app, `localStorage.setItem("k","v")`, reload, still there; also after 30 minutes (token refresh keeps the same origin).
   4. Cookie tossing is dead: in the devtools console **of the preview frame** run `document.cookie="rfy_sid=x; Domain=<PD>; Path=/api"` (and with `Domain=rarefytech.com` for option 1), then reload the lab tab and use it: still logged in as yourself, workspace still yours.
   5. Isolation: in the preview frame console `fetch("https://ailabs.rarefytech.com/api/config",{credentials:"include"})` fails (blocked / 403); `new Image().src="https://ailabs.rarefytech.com/api/config"` errors in the Network tab (403).
   6. From a terminal: `curl -si https://ailabs.rarefytech.com/preview/x/` is 404; `curl -si https://p-<label>.<PD>/api/config` is 404; `curl -si https://p-<label>.<PD>/preview/bad/` is 404; a websocket (HMR) of a running app works (Network > WS).
   7. A second student's workspace gets a different `p-<label>` host and cannot read the first one's storage.
   Offline proof of all of the above, no VPS needed: `infra/check-caddy-preview-origin.sh`, and in `e2e/`: `E2E_PREVIEW_ORIGIN=1 bunx playwright test preview-origin preview-origin-attack --workers=1` (two real origins in Chromium, real TLS for the cookie/Sec-Fetch cases: hostile app, cookie tossing, storage-using app, websocket, two workspaces).
7. **Rollback:** empty `PREVIEW_ORIGIN_TEMPLATE` in `.env`, `rm infra/preview-origin.d/preview.caddy`, run the force-recreate above. Previews go straight back to the lab origin under the #60 sandbox and the lab goes back to the plain `rfy_sid` cookie name (so, once more, everyone's session cookie changes: do it between classes; class-code students just re-enter the code). Browsers keep stored data only on the preview origins, which is simply unused afterwards. The wildcard DNS record can stay or go.

### Shared mode (`PREVIEW_ORIGIN_TEMPLATE=https://preview.example.com`): read before using

In shared mode **every student's preview is the same origin.** Their apps run under the CSP sandbox, so the in-memory stand-in is what protects them from each other, but any page that gets out of the sandbox (or any browser that does not honour it for some document type) can read **every other student's `localStorage` and cookies** for that origin, and one student's page can write the others'. It is only the "one wall between previews and the lab" option, not student-to-student isolation. **Use per-workspace mode** (`p-{label}`), which is the recommended and tested configuration; the shared mode is kept for operators who cannot get a wildcard record.

### Not verified without the real VPS / Cloudflare

- That the Cloudflare edge certificate for `p-<label>.<PD>` is served (Universal SSL should cover it; confirm in the dashboard), and Full vs Full (strict) with the Origin CA certificate.
- Websocket upgrades (HMR) through Cloudflare on the wildcard host (the local proof covers the API and Caddy only), and that no Cloudflare rule challenges or rewrites the preview hostnames.
- That Cloudflare passes `Sec-Fetch-*` and `X-Forwarded-Proto: https` through to Caddy (it does for proxied traffic; the lab's same-site refusal and the `__Host-` cookie depend on them, step 6.2 and 6.5 prove it).
- Other `*.rarefytech.com` sites for domain-wide cookies (option 1 only), and anything else the wildcard DNS record newly exposes on the VPS: the Caddy block answers only `/preview/*`, everything else is 404.
- Browser third-party-storage behaviour for a framed preview on a different registrable domain (option 2), in Safari especially.
- The Caddy global `servers { trusted_proxies }` of #64 applies to the preview block as well; the local check proves a non-Cloudflare peer cannot spoof the client IP there, not the Cloudflare-side end to end.
- Service workers on a preview are scoped to `/preview/<token>/`, which changes with each token; they are not expected to survive a token refresh.
- Residual (accepted): a plain-http local setup issues the plain `rfy_sid` name (no `Secure` possible), so the cookie-tossing fix is proven only over TLS; production is https. Chromium sends `Sec-Fetch-*` only over https, so the lab's same-site refusal is likewise TLS-only (the e2e attack spec runs over TLS for that reason).
