# Security review status (spec #56)

State of the pre-class security review. Public repo: this table says **what, status and where fixed**, not how to exploit.
Statuses: **fixed** (code or config in the repo, with a test), **mitigated** (risk reduced, not gone), **residual** (accepted,
known), **operator** (needs a step on the live box that only the maintainer can do: `class-deploy.md` section 9).

> **Label provenance.** The review report is local to the maintainer (`/tmp/claude-1000/sec-review/REPORT.md`) and was not
> available when this table was written. The finding labels below are mapped from the parent spec (#56) and the
> sub-issues; **check each C1/H/M label against the report and correct this table if a number differs.**

## Findings

| ID | Finding (short) | Status | Where fixed | Residual risk, in plain words |
|---|---|---|---|---|
| C1 | Lesson grading ran student-controlled code on the API host | **fixed** | #57 (grade route off by default + Caddy 503 block), #65 (grading only in a throwaway no-network runsc sandbox through the docker proxy) | Grading is off by default. When on, a verdict can be forged by student code (the check runs next to the student's own files), so it is practice feedback, not a record. Turning it on is an operator step (`vps-deploy-notes.md`) |
| H1 | A workspace could be created or revived for any known or guessed id, bypassing seat, caps, pause and revocation | **fixed** | #58 (workspace routes resume-only; create only through the authenticated route; owner check fails closed) | None known. Covered by `no-implicit-create` and ownership tests |
| H2 | A preview page ran with the lab's own origin and privileges | **fixed** (stopgap) / **operator** (full fix) | #60 (cross-site and cookie stripping, CSP sandbox), #66 (optional separate preview origin, `__Host-` session cookie, Caddy block) | The separate origin is OFF by default and needs a domain decision, DNS and a Cloudflare certificate. On a sibling subdomain of the lab, cookie tossing is only partly blocked: use a separate registrable domain. In shared mode all previews share one origin. Previews with absolute-path assets (`/app.js`) break on the preview host. Cloudflare end-to-end behaviour is not verified without the live box |
| H3 | Workspaces could reach the host, cloud metadata and private ranges | **fixed** / **operator** | #61 (`egress-lockdown.sh`, API bound to 127.0.0.1, verify.sh egress section) | The rules live in the host firewall, not the repo: applying them, the systemd unit and the live probe are operator steps (`preclass-check.sh --probe`). Anything on the public internet is still reachable (exfiltration, abuse of allowed hosts, DNS tunnelling via the two resolvers) |
| M1 | The seat's model key is readable inside the workspace | **residual** (by design) | n/a; reduced exposure only: key is installed for `opencode`, never in snapshots or admin listings | The student must be able to run the agent, so the process holding the key runs in their container and they can read it. A leaked key costs one seat until the provider key is deleted: **rotate or delete all keys after class** (`class-deploy.md` 9j) |
| M2 | No cross-site (Origin) checks on state-changing requests and websocket upgrades | **fixed** | #59 | Needs `PUBLIC_ORIGINS` for any extra browser origin (the API refuses to start in preview-origin mode without it) |
| M3 | Admin token: weak or placeholder accepted, non-constant-time compare | **fixed** / **operator** | #59 (admin routes 503 unless token >= 24 chars and not the placeholder; constant-time compare; failure bucket exempts the real token) | Rotating the token is manual (`.env`, `up -d api`) and should be done after every class; the pre-#59 token on the VPS may be too short: check its length before deploying |
| M4 | Class codes never expired; no revocation; reclaim did not invalidate old sessions; client chose its session id | **fixed** | #63 (absolute expiry, revoke seat/batch/all, rotation on reclaim, server-minted ids) | Seats issued before the change expire a day after `createdAt`: re-issue on the class day. Convex seat backend is covered by contract tests but **not exercised against a deployed Convex instance** |
| M5 | Wrong client IP behind Cloudflare (per-IP limits and quotas) | **fixed** | #64 (Caddy trusts forwarded headers only from Cloudflare ranges; API trusts only loopback-set `X-Real-Client-IP`) | The Cloudflare range list must be refreshed about monthly (`refresh-cloudflare-ips.sh --check`) |
| M6 | No rate limits on creation, claims, grading | **fixed** | #64 (token buckets sized for 60 students on one NAT) | One student on the shared NAT can burn the wrong-code budget and slow typo'd claims for the class; visible in logs, tunable by env |
| M7 | No disk quota: one student could fill the host disk | **mitigated** | #64 (soft quota enforced by a reaper, host free-space guard, critical-stop) | Not a hard filesystem limit: a student can overshoot by about one reaper interval. Thresholds must match the box (`class-deploy.md` 9g) |
| M8 | Docker's default address pools run out at about 30 workspace networks | **fixed** / **operator** | #64 (`setup-docker-address-pools.sh`, merge-safe, rollback) | Applying it restarts Docker once (outside class). `check-address-pools.sh 120` proves it on the box |
| M9 | Vulnerable and unpinned dependencies and images | **fixed** | #62 (framework upgrade, lockfile and frozen installs, pinned image tags) | Advisories appear over time: re-run the audit before each class. `LAB_IMAGE` should be pinned by digest on the box |
| (extra) | A compromised API could have driven the Docker socket (root on the host) | **fixed** | #67 (filtering docker-proxy is the only socket holder; privileged, host mounts, other images refused) | Proxy exercised with runc locally; the real `runsc` string and volume permissions are confirmed by the first workspace on the VPS. A compromised API can still fill the proxy's connection cap (availability only) |
| (extra) | Normal flows regressing under the hardening | **fixed** | #69 (end-to-end student journey with everything on) | Browser e2e does not cover Cloudflare or real TLS |

## What only the live box can prove

`sudo infra/preclass-check.sh --probe` on the VPS (no FAIL required) covers compose health, no socket in the api, loopback-only API,
secrets present (length only), egress chains and a live probe, runsc and address pools, disk and capacity against the box, Caddy
config freshness, route behaviour through Caddy, firewall and leftovers. Not covered by anything in the repo: Cloudflare settings
(SSL mode, certificates, WAF), provider firewall, the real OpenCode Go keys and models, the Convex deployment, and the load test
at class size (`class-deploy.md` 9h).
