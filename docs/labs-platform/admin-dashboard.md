# Admin dashboard: runbook (#70 / #74)

For the operator. Companion to `vps-deploy-notes.md` ("Admin sign-in and the admin page (#71)") and `infra/RUNBOOK.md`. Every command runs on the VPS from the repo root; `DC` below means `docker compose --env-file .env -f infra/compose.yaml`.

## 1. Add the first admin

Admin = a signed-in account whose `role` is `admin`, OR whose email is in `ADMIN_EMAILS` **and marked verified**. Sign-up is closed by default (`ENABLE_SIGNUP` empty), so you create the account from the box.

1. `.env`: `BETTER_AUTH_SECRET` (long random, `openssl rand -hex 32`), `BETTER_AUTH_URL=https://<your host>` (sets the cookie `Secure` flag), optionally `ADMIN_EMAILS=you@example.com` (comma list, exact match, no wildcards). Then `$DC up -d api`.
2. Migrate the database once (idempotent, additive; back up first with `pg_dump`, see vps-deploy-notes):
   ```sh
   $DC exec api bun packages/auth/src/migrate.ts          # prints: applied 0001_auth_and_guided.sql ...
   $DC exec postgres psql -U labs -c '\dt'                 # user, session, account, verification, organization, member, invitation
   ```
3. Create the admin (password from the environment, never argv; 10-128 chars):
   ```sh
   $DC exec -e ADMIN_PASSWORD='a-long-passphrase' api bun packages/auth/src/create-admin.ts you@example.com "Your Name"
   # created admin you@example.com   (re-running promotes, verifies and RESETS the password)
   ```
   This sets `role=admin` and a verified email in one step: it is the vouching step.
4. Allowlist only (you made the account some other way): nothing sends verification mail, so mark it verified by hand, or the allowlist is ignored:
   ```sh
   $DC exec postgres psql -U labs -c "UPDATE \"user\" SET email_verified = true WHERE email = 'you@example.com';"
   ```
5. Sign in at `/sign-in`, open `/admin`. Run `sudo infra/preclass-check.sh`: the "admin dashboard" section must have no FAIL.

## 2. Grant and revoke afterwards

Role and verification are read from the database on every request (no cookie cache): a change applies on the very next request, no restart, no sign-out needed.

```sh
# grant (or just re-run create-admin.ts, which also sets a password)
$DC exec postgres psql -U labs -c "UPDATE \"user\" SET role = 'admin', email_verified = true WHERE email = 'person@example.com';"
# revoke
$DC exec postgres psql -U labs -c "UPDATE \"user\" SET role = 'user' WHERE email = 'person@example.com';"
# list who is an admin
$DC exec postgres psql -U labs -c "SELECT email, role, email_verified FROM \"user\" WHERE role = 'admin';"
```
If the person is also in `ADMIN_EMAILS` (and verified), revoking the role is not enough: remove the email from `.env` and `$DC up -d api`, or set `email_verified = false`. To cut one person off immediately you can also delete their rows in `session` (`DELETE FROM session WHERE user_id = (SELECT id FROM "user" WHERE email = '...');`), though a revoked role already stops the next request.

## 3. Break-glass: locked out

Work from the box; nothing here needs an admin session.

- **Wrong password / forgot it:** re-run `create-admin.ts` with the same email: it sets a new password (and re-asserts role and verified email).
- **429 on sign-in** ("Too many attempts"): failed sign-ins spend two buckets, per client IP (10 burst, 6/min) and per account email from any IP (20 burst, 12/min); a correct password is also refused while a bucket is empty, by design. Who is affected: only *new* sign-ins; an admin who is already signed in keeps working (the dashboard buckets are separate), and `ADMIN_TOKEN` scripts keep working. How long: a bucket refills one attempt every 5-10 s, so if the guessing stops, sign-in works again within seconds (`Retry-After` says how long). **If someone keeps guessing** at your email (more than 12 wrong attempts a minute) or sits on your school's NAT (more than 6/min), sign-in stays refused for as long as they do. Recovery, in order:
  1. `$DC restart api` clears the buckets (they live in API memory; it briefly interrupts the API, so do it outside a live class): that gives you 10-20 attempts, enough to sign in once. Sign in at once; the session then keeps working while the spray continues.
  2. Stop the spray at its source: in Cloudflare (Security > Events shows the offending IPs) block the IP or add a rate-limiting rule on `/api/auth/sign-in/*`. See section 4.
  3. Or raise the budget for the incident: `RATE_AUTH_FAIL_ACCOUNT_BURST=200` (and `RATE_AUTH_FAIL_BURST` for a shared NAT) in `.env`, `$DC up -d api`; lower it again afterwards.
  Nothing locks the account itself: there is no lock-out state in the database to clear.
- **No admin account at all:** `create-admin.ts` as above; it needs only shell access and `POSTGRES_URL`/`BETTER_AUTH_SECRET` from the container.
- **Only scripts needed (kill switch, pause, seats, reconcile):** the operator token still works on `/api/admin/*`: `curl -H "Authorization: Bearer $ADMIN_TOKEN" -X POST https://<host>/api/admin/creation -H 'content-type: application/json' -d '{"paused":true}'`. It is **not** accepted by the dashboard (`/admin`, `/api/dash/*`): the dashboard is for people with accounts.
- **Auth tables missing** (sign-in answers 503 `auth_unavailable`, `/admin` says unavailable): run the migration (section 1, step 2).
- **Dashboard 429s while you click around:** see section 5; `$DC restart api` clears the buckets.

## 4. Cloudflare

- **SSL/TLS mode: Full (strict)** with a certificate on the origin (Caddy's automatic HTTPS does this). Never "Flexible": it would send the session cookie and the sign-in password over plain HTTP between Cloudflare and the box.
- **No caching, no rewriting on `/admin*` and `/api/*`.** Add a Cache Rule: URI path starts with `/admin` or `/api/` or `/sign-in` -> *Bypass cache*. Turn off Rocket Loader, Auto Minify, Email Obfuscation and Mirage for these paths (a Configuration Rule), and add no Transform/Rewrite rule on them. The origin already answers `Cache-Control: no-store`, `Pragma: no-cache`, `CDN-Cache-Control: no-store` and `Cloudflare-CDN-Cache-Control: no-store` on all of them (the Caddyfile replaces whatever the upstream sent, `infra/check-caddy-admin.sh` proves it), so the Cache Rule is a second lock, not the only one.
- **Real client IP:** Caddy trusts `CF-Connecting-IP` only from Cloudflare's published ranges (`infra/cloudflare-ips.caddy`, `refresh-cloudflare-ips.sh`). Keep the DNS record proxied (orange cloud) and the range list current: if a Cloudflare address is missing from the list, Caddy ignores its `CF-Connecting-IP` and every visitor behind that edge shares one rate-limit key (the Cloudflare address).
- **Access policy (optional second gate).** You can put Cloudflare Access in front of `/admin*` (and `/sign-in`) so only your identity provider's users reach the page at all. Worth it if you run the lab publicly and want sign-in probing to stop at Cloudflare. The trade-offs: the dashboard's own `/api/dash/*` calls come from the same browser, so the Access policy must cover that path as well or the page loads and its data does not; it is a second login to maintain; and it does not replace the app's admin check (a bypassed or misconfigured Access policy must still end at a 401/403 from the API, which `preclass-check.sh` verifies). Never put Access on `/api/playgrounds`, `/ws/*` or `/preview/*`: students use those.

## 5. Rate limits: where they live, and why not in Caddy

The stock `caddy:2.11.9-alpine` image has **no `rate_limit` module** (it is a third-party plugin and the project pins the stock image). So the limit for admin routes lives **in the API**, as token buckets keyed by the real client IP (Caddy hands the API a trusted `X-Real-Client-IP`, #64) and, where there is a session, by account. It is verified *through* the Caddy config by `infra/check-caddy-admin.sh`, which runs real `caddy:2.11.9-alpine` in front of the real API. The Caddyfile contributes only a 1 MB request-body cap on these routes (a size limit, not a rate limit). Defaults (`RATE_<NAME>_BURST` / `RATE_<NAME>_PER_MIN` override them; 429 + `Retry-After`, never cached):

| Route family | Bucket | Burst | Per min | Meant for |
|---|---|---|---|---|
| `/api/dash/*` signed-in admin | `DASH_ACCOUNT` per account | 300 | 300 | a 5 s poll of ~4 endpoints is ~48/min per open tab, so 6 tabs (288/min) plus clicking around still fit; a runaway script does not |
| `/api/dash/*` signed-in admin | `DASH_IP` per IP | 600 | 600 | several admins, several tabs each, on one office NAT |
| `/api/dash/seats*` writes (create, revoke, expiry, key) | `DASH_SEAT_WRITE` per account | 20 | 20 | the class setup and a few corrections; a runaway script or stolen session |
| `/api/dash/*` refused (401/403) | `DASH_FAIL` per IP | 20 | 10 | a stranger probing; a signed-in admin is never throttled by it |
| `/api/admin/*` correct token | `ADMIN_OK` per IP, `ADMIN_ACTOR` for actor `token` | 300 / 600 | 300 / 600 | scripts |
| `/api/admin/*` wrong token | `ADMIN_FAIL` per IP | 20 | 10 | token guessing; the correct token is checked first, so wrong guesses never lock the operator out |
| `/api/auth/*` every call | `AUTH_REQ` per IP | 300 | 300 | ceiling for one school NAT |
| failed sign-ins | `AUTH_FAIL` per IP / `AUTH_FAIL_ACCOUNT` per email | 10 / 20 | 6 / 12 | online password guessing (only failures spend) |

State is per API process and lost on restart. The `/admin` page itself is served by the web container, which Caddy cannot limit either; but every render makes one call to `/api/dash/me`, which is limited (the web forwards the visitor's real IP for this), so page loads are bounded by the same buckets. Trade-off, as with sign-in: someone who sprays refused calls from a shared NAT can slow other anonymous visitors on that NAT, never a signed-in admin.

## 6. What the dashboard shows, and does not

The rule is **metadata only**: the admin surfaces describe the lab (who/what/when/how much), never what a student wrote or said. What the API returns:

- `GET /api/dash/me` (session only): `id`, `email`, `role`, `via` of the signed-in admin.
- `GET /api/dash/workspaces` (session only): paginated, filterable table of active and recently ended workspaces (allowlisted projection: status, owner email or HMAC ref, seat id/label, lesson/lab ids, timestamps/durations, preview/agent activity signals).
- `GET /api/dash/workspaces/:id` (session only): the same allowlisted workspace projection plus on-demand live container stats, heartbeat age, preview last-seen state, recent check/submission metadata, and the redacted agent audit tail (see section 6a).
- `POST /api/dash/workspaces/:id/destroy` (session only, audited first): destroys a workspace and removes its files without taking a snapshot (see section 7a).
- `GET /api/dash/audit` (session only): newest-first paged view of the durable admin audit log (see section 7a).
- `GET /api/dash/seats` and the seat writes `POST /api/dash/seats`, `/:id/revoke`, `/:id/expiry`, `/:id/key` (session only, audited first): the Seats section, see section 7c. Listings carry masked codes and never a key.
- `GET /api/admin/workspaces` (operator token): host disk (free/total bytes and percent, thresholds), the per-workspace quota, and per live workspace `id`, `status`, `track`, `createdAt`, `expiresAt`, measured `usedMb`, `measuredAt`, `over`, `hardBreached`, `softMb`. No owner, no seat, no files.
- `GET /api/admin/seats` (operator token): per seat `id`, a **masked** `code` (`ab••-••••`), `label`, `createdAt`, `expiresAt`, `revokedAt`, `status`, `batch`, `workspaceId`. Model/seat keys are never returned.
- The one place a full class code leaves the API is the `201` answer of `POST /api/admin/seats`, once, to the operator who just issued it.

It **never** returns: model/seat keys, owner keys, rotated session ids, preview tokens, session cookies or password hashes, file contents, terminal content, check hints or grade logs, agent conversations, or the source of submissions. Any future content inspection must require a typed reason, be audited and notify the student (#70 story 40); it does not exist today.

## 6a. Workspace detail drawer and container stats (#75)

Selecting a row in the workspace table (by click, or `Enter`/`Space` on the focused row) opens a non-modal detail drawer (`WorkspaceDrawer.svelte`) beside the table so the table stays live behind it; `Escape` closes the drawer and restores focus to the row.

- **What the drawer shows:**
  - The allowlisted workspace fields (reusing `projectAdminWorkspace`, the exact same projection as the table).
  - Live container stats (`cpuPercent` of one core, `memoryUsedBytes` minus reclaimable page cache vs `memoryLimitBytes`, `pids`, `uptimeSeconds`), rendered with text labels alongside any meter bars, or an explicit `"Stats unavailable"` state when absent.
  - Last heartbeat timestamp/age, honest preview state (`seen starting or ready in the last 5 minutes` or `last seen <state> <ago>`, never a live probe), and whether the API started an agent server for the workspace.
  - Recent check attempts (time, lesson, step, pass/fail, failure count — never hint text) and submission outcomes (time, lesson, step, status — never grade logs or source).
  - Redacted agent audit tail (last 20 tool calls: sequence, tool name, policy decision, duration in ms, and a short scrubbed command/path summary — never `fs.write` content or tool output), rendered strictly as text under the admin CSP.
  - The actions slot (Destroy today; #77 adds extend/etc.).
- **What it never shows:** seat codes, seat or model keys, owner keys or cookies, rotated session ids, preview tokens, student files or source code, check failure hints or grading logs, terminal scrollback, raw agent conversations, or env/auth secrets.
- **Cost of stats & why they are on demand:** `DockerDriver.stats()` issues two allow-listed engine GETs through `docker-proxy` (`GET /containers/rfy-<id>/json` for `State.StartedAt` and `GET /containers/rfy-<id>/stats?stream=false` for CPU/memory/PIDs). The socket proxy restricts both to `rfy.workspace`-labelled containers and requires `stream=false` with no other query parameters (blocking streaming `/stats` connections). `one-shot=true` is intentionally not used because it omits `precpu_stats`, leaving CPU% uncomputable on a single call; `stream=false` samples twice inside `dockerd` (~1 s of engine wall time, minimal CPU). To protect the 1 vCPU VPS, stats are **never** fetched during the table poll — only on demand when a drawer is open for an `active` workspace, cached per workspace for 4 s with in-flight deduplication and a 3 s timeout, and refreshed every ~5 s while the drawer is open (paused when the tab is hidden, aborted on close). On `DRIVER=local` (which omits `stats()`) or under `runsc`/gVisor where some or all counters are zero or absent, missing figures are left out honestly (`"Stats unavailable"` / `"not reported"`) and the rest of the drawer still loads normally.

## 7. Who did it: the actor model

- A signed-in admin acts as their own identity: `user:<user id>` (the account id, not the email).
- A script that presents `ADMIN_TOKEN` acts as the distinct actor `token`. The dashboard never accepts the token, so human actions always carry a personal identity and automation is still attributable.
- Instructor/teach actions record the signed-in user id as before.

## 7a. The admin audit log (#76)

**What it records.** Every administrator action that changes something: destroy a workspace from the dashboard (`POST /api/dash/workspaces/:id/destroy`) and the token-driven script routes (`seats-add`, `seat-revoke`, `seat-expiry`, `kill-switch`, `pause-creation`, `resume-creation`). The #77 actions (`extend`, `pause-creation`, `resume-creation`, `reconcile`, `reconcile-done`) call the same function, `recordAdminAction(actor, action, target, detail)` in `apps/api/src/admin-audit.ts`. Each call also writes one greppable `[audit] admin ...` line to the API log and adds to the in-memory teach audit list (instructors still see it there); the file below is the durable record.

**Where.** `$AUDIT_FILE`, default `$DATA_DIR/admin-audit.jsonl`. In the compose stack `DATA_DIR=/data/seats`, so it sits next to `seats.json` on the same volume: `/data/seats/admin-audit.jsonl`. The file is mode 0600.

**Why a file and not a table.** It keeps working when Postgres is down (when an operator most needs to destroy things and be on the record), needs no migration, survives API restarts and redeploys with the volume, and can be read from the host with `jq`. The dashboard needs nothing more than "newest first, paged".

**Format.** One JSON object per line, append-only:

```json
{"id":"1796000000000-000000","at":"2026-11-29T10:15:00.000Z","actor":"user:3f2a...","actorEmail":"boss@example.com","action":"destroy","workspaceId":"<uuid>","seatId":null,"detail":{"result":"destroyed"}}
```

- `actor`: `user:<account id>` plus `actorEmail` (the address the dashboard header shows) for a signed-in admin, or the literal `token` (no email) for a script presenting `ADMIN_TOKEN`.
- `detail` is an allowlist of short scalars: `reason`, `result`, `status`, `minutes`, `count`, `paused`, `newExpiresAt`, `clamped`, `batch`. Any other key a caller passes is dropped before it is written (tested with planted canaries), strings are cut at 200 characters and kept on one line.
- A repeated destroy of an already-ended workspace is recorded too, with `result: "already"` (who tried, when); a destroy of an id the API never held answers 404 and records nothing.

**Append-only.** The API exposes no route and no function that edits or deletes an entry. Each entry is one `O_APPEND` write followed by `fsync`, synchronously, so concurrent requests cannot interleave lines and a crash loses at most the entry in flight. A torn last line is skipped when reading and fenced off by a newline before the next append. **When the audit cannot be written (disk full, volume gone):** every dashboard action (destroy, extend, pause/resume, reconcile) is *audit first, then act*: if the entry cannot be written the answer is `500 {code:"audit_unavailable"}` and nothing is destroyed, because a destructive admin action with no record is worse than a delayed one. The operator-token routes (kill switch, pause, seats) are the opposite on purpose: they *act first* and record best-effort (`[audit] WRITE FAILED` in the API log), so a full disk can never block the instructor's emergency kill switch. A rotation that fails does not lose the entry (it keeps appending to the current file). Ids (`time-ms` + counter) resume from the newest entry on disk after a restart, so a clock that went backwards cannot reorder the log. Control characters, ANSI escapes and Unicode line separators in any recorded string are replaced by a space before the file, the API log or the teach list see them. (Root on the host can of course edit the file: it is a record of API actions, not tamper-proof storage; ship it off-box if you need that.)

**Retention.** Bounded on disk: at `AUDIT_MAX_MB` (default 5) the file is renamed `admin-audit.jsonl.1`, older ones shift up, and only `AUDIT_KEEP_FILES` (default 5) files are kept, so about 25 MB, tens of thousands of actions. The oldest are dropped first.

**Reading it.**

- Dashboard: `/admin` has a collapsible "Audit log" panel (time shown relative with the absolute time on hover, who, action, workspace, result), newest first, "Show older" for more. It reads `GET /api/dash/audit?limit=1-200&before=<next>` (admin session only, `no-store`, the cursor is the `next` of the previous page).
- Host, newest 20 as a table:

```sh
sudo tail -n 200 /var/lib/docker/volumes/<project>_seats/_data/admin-audit.jsonl | jq -rs 'reverse | .[:20][] | [.at, .actor, (.actorEmail // "-"), .action, (.workspaceId // "-"), (.detail.result // "-")] | @tsv'
# or inside the container:  $DC exec api sh -c 'tail -n 200 /data/seats/admin-audit.jsonl' | jq -c .
```

(Find the volume with `docker volume ls | grep seats`. Include `admin-audit.jsonl.1` ... for older history; `jq` on a torn last line prints a parse error for that line only.)

**Never recorded.** Seat codes, model or seat keys, owner keys or cookies, file contents, terminal content, agent conversations, passwords. Workspaces and seats appear only as ids.

**Admin destroy semantics.** Same teardown as a seat revoke: every open terminal/preview/agent socket and stream is closed first, the workspace is marked destroyed (one "ended" entry for the table's Include-ended view, never two), then the container and volume are removed. **No snapshot is taken**: an admin destroy is a trust or ops action and a snapshot would keep the files being removed (the owner's own stop and the TTL expiry still snapshot). It is idempotent and safe to retry. **A seat's live workspace:** destroying it frees the seat, so the student's next redeem of the same class code starts a *fresh* workspace (new id, empty files, the seat's key injected again); their open tab's sockets are closed and its requests answer "ended". This is intended (the admin removed the workspace, not the seat; to stop the student, revoke the seat). A workspace destroyed while it is still being provisioned makes the claim answer `409 workspace_removed` and the half-built container is removed.

## 7b. Dashboard actions: extend, pause/resume, reconcile (#77)

All three are session-admin only (`/api/dash/*`: the token is refused), state-changing (so the Origin/CSRF rule applies), rate limited by the dashboard buckets, and **audit first**: if the audit entry cannot be written the answer is `500 {code:"audit_unavailable"}` and nothing changes. The token routes keep working and act as actor `token`.

**Extend** (`POST /api/dash/workspaces/:id/extend {minutes}`; the "Extend" button on a table row and in the detail drawer's Actions slot, next to Destroy; both refetch the table, the drawer and the audit panel through the shared `ADMIN_CHANGED` event).
- `minutes` is a whole number 1 to 240 (shared with `/api/teach/extend` via `validExtendMinutes` / `computeExtendedExpiry` in `apps/api/src/admin-actions.ts`; fractions, strings, `NaN`, missing return `400 bad_minutes` on the dashboard route).
- Adds the minutes to the current expiry, or to *now* if the expiry already lapsed but the 60-second sweep has not run yet (it never leaves a workspace in the past). **Not idempotent**: every call adds again. It re-arms the 15-minute expiry warning and sends the student a toast. A sleeping workspace is extended but not woken.
- Unknown id: `404`. Destroyed or ended workspace: `409 workspace_ended`.
- **Seat clamp (#63): not overridden.** A class workspace never outlives its seat's code; the extension is clamped to the seat expiry and the answer says so: `{clamped:true, expiresAt: <effective>, seatExpiresAt}`. Reason: the code's expiry is the statement of when the class ends and `enforceSeatLifecycle` would end the workspace then anyway. To give more time, extend the seat first (`POST /api/admin/seats/:id/expiry`, see the seats script); the workspace follows. A revoked, removed or expired seat answers `409 seat_ended`; an unreachable seat store `503` (fails closed).
- Audit: `extend`, target workspace (and seat), detail `{minutes, newExpiresAt, clamped}`.

**Pause / resume creation** (`GET`/`POST /api/dash/creation`, `{paused: boolean}`; the card above the table). The very same flag `POST /api/admin/creation` and the kill switch's `?pause=1` use (one source of truth: `isCreationPaused()`); the GET is what the overview bar reads. While paused: new workspaces are refused (`503 paused`) and a *sleeping* workspace cannot be woken (#58); workspaces that are running are untouched and their terminals, files and agents keep working. Pausing asks for confirmation, resuming does not. Audit: `pause-creation` / `resume-creation`, detail `{paused, result: changed|unchanged}`. The flag lives in API memory: an API restart resumes creation.

**Reconcile** (`POST /api/dash/reconcile`; "Reconcile…" opens a preview). It is destructive, so two steps:
1. `{dryRun:true}` (or `?dryRun=1`) changes nothing and takes no lock: it returns `{counts:{orphans, lost}, orphans:[ids], lost:[ids]}`. Orphans are workspaces on the host that no live session owns; "lost" are sessions whose workspace vanished from the host. Not audited (read only).
2. `{confirm:true}` runs it (without `confirm`: `400 confirm_required`). Returns `{removed, lost, errors, timedOut, durationMs}`. Audited as two entries: `reconcile` (before anything is touched, detail `{count: planned, status:"started"}`) and `reconcile-done` (`{count: removed, status:"errors=N"}`); counts only, never container names or owner keys.

Safety rules (also for the token route, which shares the implementation and returns the old `{orphansDestroyed, lost}` plus the new fields):
- Scope: `driver.list()` returns only what carries our `rfy.workspace` label (docker containers, volumes, networks) or our own workspace folders (local driver: only real directories whose name is a plain id, `[A-Za-z0-9][A-Za-z0-9_-]*`: never files, symlinks, dotfiles, names with dots or spaces, or internal `_`-prefixed directories like `_grading`; a missing root is empty, any other read error fails closed). Lost-ness is judged as of the run's start, so a workspace created while a slow listing ran is never marked lost; a non-lab container is never a candidate. Both go through the docker proxy like every driver call.
- **Races fixed:** (a) a workspace still being *provisioned* is never an orphan and never "lost", however slow the cold start (before, a create taking over 30 s could be marked lost mid-build); both `/api/playgrounds` and `/api/guided-sessions` mark the id for the whole provisioning. (b) A guided session holds a workspace without a playground record and was reaped as an orphan; guided sessions now count as live. (c) Every orphan is re-checked right before it is destroyed. (d) Lost candidates are fixed at `driver.list()` time (and re-checked before marking), so a workspace created or finishing provisioning while orphans are being torn down is never falsely marked lost against a stale list. (e) A failing `driver.list()` throws and aborts with `502 backend_unavailable` (fails closed) instead of treating live workspaces as missing.
- One real run at a time: a second gets `409 reconcile_running`.
- Bounded: `RECONCILE_TIMEOUT_MS` (default 60000, max 600000) for the whole run. A destroy that hangs ends the run with `timedOut:true` (counted as an error; run again) and releases the lock. A failed destroy is an error, not a removal.

## 7c. Seats: class codes and agent keys from the dashboard

The **Seats** section of `/admin` (between the host cards and the workspace table) does what `scripts/seats.ts` and `/api/admin/seats*` do, for a signed-in admin: list seats, create seats, revoke, shorten or extend the expiry, and replace a seat's agent key. The operator-token routes and `scripts/seats.ts` are untouched and keep working (the dashboard still refuses the token, and the token routes still act as actor `token`); both use the same store functions in `apps/api/src/seats.ts`, so a seat made in one place shows in the other.

**What the table shows.** Per seat: label, **masked** code (`AB••-••••`), status (Active / Expired / Revoked, always a word), expiry (absolute time and "in N days"), batch (first 8 characters of the batch id), and whether a workspace is running on it ("In use"). Per row: *Expiry*, *Replace key*, *Revoke* (not offered for a revoked seat).

**Creating seats.** "Create seats..." opens a dialog with two ways in:
1. *Labels + one shared key*: one label per line (a name, a laptop number) and ONE agent key that every seat uses.
2. *Paste `label,key` lines*: the format of `scripts/seats.ts` (split at the last comma; blank lines and `#` comments skipped). Each seat gets its own key. The box hides what you paste and is emptied when you press Create.

Expiry is a choice of 1, 3, 7, 14 ("program") or 30 days, or "Server default": `SEAT_CODE_TTL_MIN` (default one day; for a multi-day program set it to `20160` for 14 days, see the multi-day runbook). Up to 500 seats per call (the same cap as the script), labels 1 to 80 characters with no control characters, no duplicate labels inside one batch, keys 8 to 512 printable ASCII characters with **no whitespace at all** (a pasted trailing space or newline is an error, not silently trimmed). Mistakes are listed per line before anything is sent, and the server enforces the same rules.

**The codes are shown once.** The server's `201` carries the new class codes to the admin who just created them. The dialog then shows them as `label,code` lines in a read-only box with **Copy** and **Download CSV** (`class-codes.csv`). They exist only in the page's memory: closing the dialog drops them, the list shows them masked, and no API returns a full code again (as before). A label that starts with `=`, `+`, `-` or `@` is prefixed with an apostrophe in the CSV so a spreadsheet cannot run it as a formula; fields with commas, quotes or line breaks are quoted.

### The secrecy boundary for agent keys

An agent key is **write-only**. It goes into a request body over HTTPS (create, replace key), is stored by `seats.ts` exactly like a key sent by the script, and from then on is readable only by the server when it starts a student's workspace. Specifically:
- **Never returned.** No dashboard response contains a key (create answers codes only, listing answers masked codes, every error is fixed text plus a row number). A planted-canary test greps the raw bytes of every response.
- **Never recorded.** Not in the admin audit file, not in the process log, not in the teach audit list, not in error messages. The audit `detail` allowlist cannot carry a string that long or a key at all. Labels and class codes are not in the audit either; entries hold ids and counts.
- **Never in the page.** The inputs are `type=password` (or a masked box for pasted lines), `autocomplete="off"`, and are emptied *before* the request is sent, so the key is not in the DOM while the request is in flight or afterwards (on a rejected request you re-enter it; the message says so). Nothing is written to `localStorage`, `sessionStorage`, cookies or a URL, and the page is under the strict admin CSP (no inline script, `connect-src 'self'`, no `{@html}` anywhere in these components).
- **Cross-site and form posts cannot create seats.** `/api/dash/seats*` needs the session cookie, a same-origin `Origin` / `Sec-Fetch-Site` (the dashboard rule with no token exemption) and `Content-Type: application/json` (an HTML form cannot send it, `415` otherwise).
- **Limits.** The body is capped at 400 KB for create and 4 KB for the rest, counted while streaming (`413` before parsing). Writes (create, revoke, expiry, key) spend a per-account `DASH_SEAT_WRITE` bucket (20 burst, 20 per minute, `Retry-After` on `429`) on top of the dashboard buckets; reads (the list) do not. A create is **not idempotent** (two requests make two batches): the form locks its button while a request is running.
- **Audit first.** Every write records its entry before it changes anything; if the audit cannot be written the answer is `500 audit_unavailable` and nothing changed. Entries: `seats-add {count, batch, result: started|failed}`, `seat-revoke {result: revoked|already}` (target seat and its live workspace id), `seat-extend` / `seat-shorten {minutes, newExpiresAt}` (relative to the old expiry), `seat-key-rotate {result: started}` then a second `seat-key-rotate {result: live|next-start|no-workspace}` for where the new key ended up; `seat-code-reveal {result: shown}` when an admin re-shows a code (`POST /api/dash/seats/:id/reveal`, refused for revoked seats; the key is never part of the answer).
- **Where a key still lives.** In the seat store (the `seats.json` file mode 0600 or the Convex table, as before), in the API process memory while a request runs, and in each running student workspace's home (OpenCode's credential store and the legacy `auth.json`), because that is how the agent works. A *revoked* seat has its key wiped. Whoever has shell access to the host can read `seats.json` as before; the dashboard adds no new place a key can be read from.

**Replace key (rotate).** `POST /api/dash/seats/:id/key {key}`. The class code does not change. The new key is stored at once, so every new workspace of that seat uses it. For a workspace that already exists the key is pushed the same two ways the original was put there (`credentialFiles` plus `opencode auth import`, see `injectCredentials` / `installSeatKey` in `seats.ts`), with one difference: OpenCode's import skips a credential id that is already stored ("already present"), so the rotation first runs `opencode auth logout opencode-go cred_seat` and then imports; the key travels on stdin, never in argv. The chat's agent server keeps its credentials in memory, so a running one is stopped and restarts on its next use with the new key. The dialog says which of three things happened: **live** (the running workspace has the new key), **next-start** (the workspace was asleep or could not be reached: it is flagged and the next heartbeat that wakes it installs the key before the student's next agent call; new workspaces use it at once), **no-workspace** (nothing was running). A student mid-conversation keeps working: their next agent request after the restart uses the new key. Revoked seats answer `409` (their key is wiped; a revoked code is never brought back). Under Convex the backend needs the `seats:setKey` mutation (`convex/seats.ts`): deploy it (`npx convex deploy`) before using Replace key against a Convex-backed class; the file backend needs nothing.

**Revoke** (`POST /api/dash/seats/:id/revoke`) is the same teardown as the script's `DELETE /api/admin/seats/:id`: immediate, idempotent (`already: true` the second time), the key wiped, the student's running workspace ended and their sockets closed. Two admins racing it get exactly one `revoked` and one `already`. **Expiry** (`POST /api/dash/seats/:id/expiry {expiresInMin: 0..86400}`) sets the absolute expiry to now plus that many minutes (`0` ends the class code now); the live workspace follows it (a shortened class pulls the workspace in, an extension lifts a workspace that was clamped to the old expiry), and a revoked seat answers `409`.

**Still scripts only.** Revoking a whole batch or every seat at once, and the one-time bulk load from a file on the host, stay on `/api/admin/seats/revoke` and `scripts/seats.ts` with the operator token (a mass action wants a deliberate act from a shell).

## 8. Checks

- `sudo infra/preclass-check.sh`: read-only; the "admin dashboard" section checks `BETTER_AUTH_SECRET`, `ADMIN_EMAILS`, open sign-up (warns), `no-store` on `/admin` and `/api/dash/me` through Caddy, 401 without a session, and the auth migration.
- `infra/check-caddy-admin.sh` (a dev machine with Docker and bun, not production): no-store on every admin path with a hostile upstream, cookies preserved, normal poll cadence all 200, a burst gets 429 + `Retry-After`, wrong tokens throttled, the grade route still 503.

## 9. The host overview bar (#73)

The strip at the top of `/admin` answers "is the box healthy and is there room?" without a shell. It reads `GET /api/dash/overview` (admin session only; the bearer token gets 401; `Cache-Control: no-store`). The response is **counts and numbers only**: no seat code, model key, owner key, email or workspace id (a test plants canaries and pins the exact field list, so adding a field is a deliberate change).

| Figure | Where it comes from | Cost per poll |
|---|---|---|
| Workspaces running / cap, headroom % and free slots | in-memory records; cap is `MAX_WORKSPACES_GLOBAL` (running = starting + active; hibernated ones do not count, same rule as the cap itself) | none |
| "New workspaces paused" badge | the kill-switch / pause flag (`POST /api/admin/creation`) | none |
| "Disk low" badge | the #64 disk guard (`DISK_MIN_FREE_GB` / `DISK_MIN_FREE_PCT` on `DISK_FREE_PATH`): true while creation is being refused with `disk_low` | one cached `statfs` (5 s) |
| Load 1/5/15 and CPU count | `os.loadavg()`, `os.availableParallelism()` | none |
| Memory available / total | `MemAvailable` / `MemTotal` in `/proc/meminfo` (the kernel's own estimate, not "free") | one small procfs read |
| Snapshot disk usage, free disk | sum of file sizes in `SNAPSHOT_DIR` (flat directory, at most 5000 files; "partial count" is shown past that); free space from the disk guard's `statfs` | **cached 30 s**, shared by concurrent callers |
| Provisioning ok / failed | counters at the one create path (`POST /api/playgrounds`): "ok" = the driver finished creating the workspace (and seat credentials were installed); "failed" = it threw between those points. A seat revoked or admin destroy mid-build is not counted as a fault. | none |
| Boot time p50 / p95 | create request to ready, in a ring of the **last 200** successful provisions (nearest-rank percentiles) | none |
| Seats: total, in use, active, expired, revoked | the seat store listing, cached **10 s** (it is a network call to Convex in production); "in use" = active seats with a live workspace right now | at most one listing per 10 s |

**What resets, and what "unavailable" means.** The provisioning counters and boot-time ring live in the API process: they **reset when the API restarts or is redeployed**, so the bar says "since API start" and "last N starts". A fresh API shows `–` for boot times until the first workspace is created. If the seat store cannot be reached, it returns `seats: null` (negative-cached for **5 s**, never stale counts or fake zeros) and the seat tile says "unavailable". On a machine without `/proc` or with an unprobeable disk (a dev laptop or restricted container), memory and disk figures degrade to `null` (shown as `–` in the UI) and load degrades to `0`, never an error.

**Reading the colours.** Every warning is also a word, never colour alone: headroom High at 25% or less free slots and Critical at 10% or less; load High at 1.0 per CPU and Critical at 1.5; memory High under 20% available and Critical under 10%; boot p95 High over 10 s and Critical over 30 s; provisioning failures High, Critical at 20% or more. On the 1 vCPU / 1 GB production box, a load above 1.0 and under 200 MB available are the numbers to act on (see [capacity.md](capacity.md)).

**Polling.** Both the host overview bar and the workspace table share `apps/web/src/lib/poller.ts`: each open tab polls every 5 s (with a 2.5 s phase offset on the overview bar so they interleave rather than bursting together), pauses while the tab is hidden (and refreshes the moment it is visible again), backs off (5 s, 10 s, 20 s ... up to 60 s) when the API errors, and honours `Retry-After` on a 429. While a poll is failing, the bar dims slightly and replaces the clock with `"Last updated N s ago"` so stale figures are never shown as fresh. A 401 stops all pollers and sends the person to sign in; a 403 halts polling and shows `"Access revoked: not an admin"`. The overview and the workspace table share the per-account budget in section 5 (300 requests/min), which covers several open tabs.
