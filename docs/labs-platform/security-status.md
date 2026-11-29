# Security review status (spec #56)

State of the pre-class security review. Public repo: this table says **what, status and where fixed**, not how to exploit.
Statuses: **fixed** (code or config in the repo, with a test), **mitigated** (risk reduced, not gone), **residual** (accepted,
known), **operator** (needs a step on the live box that only the maintainer can do: `class-deploy.md` section 9).

> **Labels.** C1/H1-H3/M1-M9 are the finding labels of the pre-class review (the full report was kept locally by the maintainer and is not in the repo).

## Findings

| ID | Finding (short) | Status | Where fixed | Residual risk, in plain words |
|---|---|---|---|---|
| C1 | Lesson grading ran student-controlled code on the API host | **fixed** | #57 (grade route off by default + Caddy 503 block), #65 (grading only in a throwaway no-network runsc sandbox through the docker proxy) | Grading is off by default. When on, a verdict can be forged by student code (the check runs next to the student's own files), so it is practice feedback, not a record. Turning it on is an operator step (`vps-deploy-notes.md`) |
| H1 | A workspace could be created or revived for any known or guessed id, bypassing seat, caps, pause and revocation | **fixed** | #58 (workspace routes resume-only; create only through the authenticated route; owner check fails closed) | None known. Covered by `no-implicit-create` and ownership tests |
| H2 | A preview page ran with the lab's own origin and privileges | **fixed** (stopgap) / **operator** (full fix) | #60 (cross-site and cookie stripping, CSP sandbox), #66 (optional separate preview origin, `__Host-` session cookie, Caddy block) | The separate origin is OFF by default and needs a domain decision, DNS and a Cloudflare certificate. On a sibling subdomain of the lab, cookie tossing is only partly blocked: use a separate registrable domain. In shared mode all previews share one origin. Previews with absolute-path assets (`/app.js`) break on the preview host. Cloudflare end-to-end behaviour is not verified without the live box |
| H3 | Workspaces could reach the host, cloud metadata and private ranges | **fixed** / **operator** | #61 (`egress-lockdown.sh`, API bound to 127.0.0.1, verify.sh egress section) | The rules live in the host firewall, not the repo: applying them, the systemd unit and the live probe are operator steps (`preclass-check.sh --probe`). Anything on the public internet is still reachable (exfiltration, abuse of allowed hosts, DNS tunnelling via the two resolvers) |
| M1 | The seat's model key is readable inside the workspace | **residual** (by design) | n/a; reduced exposure only: key is installed for `opencode`, never in snapshots or admin listings | The student must be able to run the agent, so the process holding the key runs in their container and they can read it. A leaked key costs one seat until the provider key is deleted: **rotate or delete all keys after class** (`class-deploy.md` 9j) |
| M2 | Preview readiness probes followed redirects (blind server-side request forgery) | **fixed** | #59 (probes never follow redirects; a 3xx counts as ready, its target is never requested) | None known |
| M3 | No cross-site (Origin) checks on state-changing requests and websocket upgrades | **fixed** | #59 | Needs `PUBLIC_ORIGINS` for any extra browser origin (the API refuses to start in preview-origin mode without it) |
| M4 | No disk quota, no rate limits, Docker's default address pools run out at about 30 workspace networks | **fixed** / **mitigated** / **operator** | #64 (rate limits sized for 60 students on one NAT; disk soft quota with a reaper, free-space guard and critical stop; `setup-docker-address-pools.sh` for 512 networks) | The disk quota is soft: a student can overshoot by about one reaper interval. Applying the address pools restarts Docker once (outside class); `check-address-pools.sh 120` proves it on the box. One student on the shared NAT can burn the wrong-code budget and slow typo'd claims for the class (visible in logs, tunable by env) |
| M5 | Admin token: unset or placeholder left the admin routes open; non-constant-time compare | **fixed** / **operator** | #59 (admin routes 503 unless the token is >= 24 chars and not the placeholder; constant-time compare; the real token is exempt from the failure bucket) | Rotating the token is manual (`.env`, `up -d api`) and should be done after every class; check its length on the VPS before deploying |
| M6 | A class code is a bearer secret: it never expired, could not be revoked, and a reclaim did not invalidate the old device | **fixed** | #63 (absolute expiry, revoke seat/batch/all, rotation on reclaim) | Seats issued before the change expire a day after `createdAt`: re-issue on the class day. The Convex seat backend is covered by contract tests but **not exercised against a deployed Convex instance** |
| M7 | The client chose its own session id and could send a session-key header | **fixed** | #59 (server-minted session ids; the header is honoured only with `ENFORCE_OWNERSHIP=0`, dev/tests) | Never set `ENFORCE_OWNERSHIP=0` in production |
| M8 | The API saw Cloudflare's IP instead of the student's (per-IP limits and quotas keyed on the wrong address) | **fixed** | #64 (Caddy trusts forwarded headers only from Cloudflare ranges; the API trusts only the loopback-set `X-Real-Client-IP`) | The Cloudflare range list must be refreshed about monthly (`refresh-cloudflare-ips.sh --check`) |
| M9 | Vulnerable and unpinned dependencies and images | **fixed** | #62 (framework upgrade, lockfile and frozen installs, pinned image tags) | Advisories appear over time: re-run the audit before each class. `LAB_IMAGE` should be pinned by digest on the box |
| (extra) | A compromised API could have driven the Docker socket (root on the host) | **fixed** | #67 (filtering docker-proxy is the only socket holder; privileged, host mounts, other images refused) | Proxy exercised with runc locally; the real `runsc` string and volume permissions are confirmed by the first workspace on the VPS. A compromised API can still fill the proxy's connection cap (availability only) |
| (extra) | Normal flows regressing under the hardening | **fixed** | #69 (end-to-end student journey with everything on) | Browser e2e does not cover Cloudflare or real TLS |

## What only the live box can prove

`sudo infra/preclass-check.sh --probe` on the VPS (no FAIL required) covers compose health, no socket in the api, loopback-only API,
secrets present (length only), egress chains and a live probe, runsc and address pools, disk and capacity against the box, Caddy
config freshness, route behaviour through Caddy, firewall and leftovers. Not covered by anything in the repo: Cloudflare settings
(SSL mode, certificates, WAF), provider firewall, the real OpenCode Go keys and models, the Convex deployment, and the load test
at class size (`class-deploy.md` 9h).
