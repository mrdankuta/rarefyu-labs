# Run a lab on your own machine (optional fallback)

The hosted workspace needs nothing installed. If you prefer your own machine, the
same base image and the same check scripts run locally with Docker:

```sh
git clone https://github.com/mrdankuta/rarefyu-labs && cd rarefyu-labs
scripts/labs-local.sh                # demo-agent track; first run builds the image
```

You get a shell in a locked-down container (non-root, no capabilities, read-only
root filesystem, memory/CPU/PID limits). Inside it:

- `lab-check` lists the track's steps; `lab-check 01-scaffold` runs that step's
  check and prints the same `PASS` / `FAIL: <hint>` verdict as the hosted Check button.
- Apps listening on ports 3000-3010 are reachable from your browser at `http://localhost:3000`.
- Your files live in the Docker volume `rfy-local-<track>` and survive restarts.
  To work in a normal folder instead: `LABS_HOST_DIR=$PWD/work scripts/labs-local.sh`.

Run one command and exit (handy for scripting): `LABS_CMD='lab-check 01-scaffold' scripts/labs-local.sh`.
Rebuild the image after pulling updates: `LABS_BUILD=1 scripts/labs-local.sh`.

This is a convenience path, not an isolation guarantee for course authors: hosted
labs additionally run under gVisor. Local mode does not include the web shell,
grading or snapshots.

## Grading switch

`scripts/labs-local.sh` has no grading. When running the full stack (`bun run dev:api`), "Submit for grade" is disabled unless `GRADING_ENABLED=1` is set for the API; otherwise the lab shows "Grading is unavailable right now". With it set, checks run in a throwaway Docker container (runc locally; `GRADING_RUNTIME` overrides, image from `LAB_IMAGE`), no network, read-only input. If Docker or the image is missing the route answers 503; `GRADING_UNSAFE_LOCAL=1` (with `GRADING_ENABLED=1`) runs the check on the host with no isolation, for throwaway dev machines only.

## Student journey regression

`e2e/tests/student-journey.spec.ts` walks one student's day (class code, terminal, files, reload, preview, grade, second device, foreign Origin, unknown id, revoke) with the hardening on. Start the API production-shaped and leave rate limits, `MAX_WORKSPACES_PER_IP`, `PUBLIC_ORIGINS` and `GRADING_ENABLED` unset: `ADMIN_TOKEN=$(openssl rand -hex 16) SEATS_REQUIRED=1 DRIVER=local E2E_TEST_HOOKS=1 API_PORT=3611 bun apps/api/src/index.ts`, plus `API_PORT=3611 bunx vite dev --port 5611` in `apps/web` (build `packages/lab-sdk` and `packages/auth` first).
Then `cd e2e && E2E_BASE_URL=http://localhost:5611 E2E_ADMIN_TOKEN=<the same token> bunx playwright test student-journey --workers=1`. It takes about 15 s and creates (and revokes) its own seats; run it serially, and expect a skip if the API is not in `SEATS_REQUIRED` mode.

## Admin gate (#71)

`e2e/tests/admin-gate.spec.ts` covers sign-in and the gated `/admin` page: anonymous redirect to sign-in (and back), signed-in non-admin forbidden page (403), admin sees the shell, allowlisted email admitted only once verified, legacy token refused by the dashboard. It needs a real Postgres with the auth tables, and the test seam that stands in for the operator's SQL:

```sh
docker run -d --name rfy-pg-e2e -e POSTGRES_USER=labs -e POSTGRES_PASSWORD=labs -e POSTGRES_DB=labs -p 127.0.0.1:55432:5432 postgres:16.16-alpine
export POSTGRES_URL=postgres://labs:labs@127.0.0.1:55432/labs
bun packages/auth/src/migrate.ts                                   # idempotent; builds nothing else
(cd packages/lab-sdk && bun run build) && (cd packages/auth && bun run build)
ADMIN_TOKEN=$(openssl rand -hex 16) BETTER_AUTH_SECRET=$(openssl rand -hex 24) BETTER_AUTH_URL=http://localhost:5611 \
  ADMIN_EMAILS=e2e-allow@example.test ENABLE_SIGNUP=1 DRIVER=local E2E_TEST_HOOKS=1 API_PORT=3611 bun apps/api/src/index.ts
# in apps/web:  API_PORT=3611 bunx vite dev --port 5611
cd e2e && E2E_BASE_URL=http://localhost:5611 E2E_ADMIN_TOKEN=<the token> bunx playwright test admin-gate --workers=1
```
`ENABLE_SIGNUP=1` is needed only because the spec registers its own accounts (sign-up is closed by default; a real admin comes from `packages/auth/src/create-admin.ts`). `E2E_TEST_HOOKS=1` adds `POST /api/_test/user-flags` (needs the admin token), which sets `emailVerified` / `role` on a user. Never set it in production (the API also refuses the hooks when `NODE_ENV=production` or `BETTER_AUTH_URL` is https). The auth package's own tests (migration idempotence, sign-up/sign-in/session, role and owner lookup) run against the same container: `TEST_POSTGRES_URL=postgres://labs:labs@127.0.0.1:55432/labs bun test` in `packages/auth` (skipped when unset).

## Admin workspace table (#72)

`e2e/tests/admin-table.spec.ts` runs on the same stack as the admin gate (Postgres, `E2E_TEST_HOOKS=1`, `ENABLE_SIGNUP=1`, `ADMIN_TOKEN`), with `SEATS_FILE` and `DATA_DIR` pointed at a throwaway folder: an admin sees workspaces created through the normal API (one under a class seat, one anonymous, one signed-in member), filters and searches find them, and a destroyed one leaves the active list and appears under "Include ended". `cd e2e && E2E_BASE_URL=http://localhost:5611 E2E_ADMIN_TOKEN=<token> bunx playwright test admin-table --workers=1`. Sign-ups are rate limited per IP (3/min after a burst of 10), so wait a minute between repeated runs of the admin specs.

## Sign-in form is a POST (no password in a URL)

`/sign-in` is `method="POST"` to a SvelteKit server action (`apps/web/src/routes/sign-in/+page.server.ts`), so it is safe before hydration and with JavaScript off. The action calls the API server-side (forwarding `X-Real-Client-IP`, `Origin`, `Host`), copies the API's `Set-Cookie` lines onto its own response (`hooks.server.ts`) and 303-redirects to the same-site `next`. A GET to `/sign-in` carrying `password`/`email` params is bounced to the clean URL; the API refuses a `password` query on `/api/auth/*` (400). SvelteKit's `csrf.checkOrigin` stays ON: svelte-adapter-bun builds the request URL as `https://<Host>` unless `PROTOCOL_HEADER`/`ORIGIN` say otherwise, which is what production serves (Cloudflare -> Caddy), so only the exact `https://<host>` Origin is accepted there (no Origin, `null`, `http://`, sibling subdomains: 403). A *local production build* served over plain http (for example behind a local Caddy on `:3713`) needs `PROTOCOL_HEADER=x-forwarded-proto` (Caddy sends it) or `ORIGIN=http://localhost:PORT` on the web process, otherwise every form POST is refused; `vite dev` skips the built-in check. `hooks.server.ts` adds a second layer: the API's host-based Origin rule for every non-API POST/PUT/PATCH/DELETE of any content type. Caddy's `Referrer-Policy: no-referrer` makes a native (no-JS) form POST send `Origin: null`, so the sign-in page sets `<meta name="referrer" content="same-origin">` for itself. The strict CSP of `/admin` also covers `/sign-in`. The e2e cases are in `admin-gate.spec.ts` (JavaScript disabled, pre-hydration, request-URL logging).

## Dashboard seat management

`e2e/tests/admin-seats.spec.ts` runs on the admin-gate stack (Postgres, `E2E_TEST_HOOKS=1`, `ENABLE_SIGNUP=1`, `ADMIN_TOKEN`) with `SEATS_REQUIRED=1`, `DRIVER=local` and `SEATS_FILE` / `AUDIT_FILE` / `DATA_DIR` in a throwaway folder. It signs in as an admin, creates seats from the Seats section (shared key and pasted lines), copies and downloads the codes, has a student claim one, shortens its expiry, replaces its key, revokes it, and greps every response, the page, storage, the audit file and the API log for planted key canaries. Pass the two files for the raw-bytes check: `E2E_AUDIT_FILE=<AUDIT_FILE> E2E_API_LOG=<the API's stdout file>`. Sign-ups are rate limited (3/min after a burst), so wait a minute between repeated runs.

## File explorer (drag to move, context menu, keyboard)

The lab's explorer is `apps/web/src/lib/components/FileTree.svelte` (UI) over `apps/web/src/lib/file-tree.ts` (pure path, move-plan, selection and keyboard logic, unit tested in `file-tree.test.ts`). Moves reuse `POST /files/rename` (it refuses to overwrite: 409; folder into itself: 400); new real empty folders use `POST /files/mkdir` (`{path}`; no `.gitkeep`; strict validation in `drivers/paths.ts` `assertNewDirPath`: relative, no `..`, no hidden names, length and depth caps; same workspace and disk-quota gates as a write). The page only reacts through `applyMoves` / `applyDeleted`, so open tabs, unsaved edits and change tracking follow a move.

`e2e/tests/file-explorer.spec.ts` covers drag moves, nested create, delete, context menu, keyboard and tabs following a move. Every test opens its own workspace, so start the API with the per-IP/owner/global workspace caps and the per-session create limit raised: `MAX_WORKSPACES_PER_IP=500 MAX_WORKSPACES_PER_OWNER=500 MAX_WORKSPACES_GLOBAL=500 RATE_CREATE_SESSION_BURST=1000 RATE_CREATE_SESSION_PER_MIN=1000` (plus the usual `DRIVER=local`), then `cd e2e && E2E_BASE_URL=http://localhost:5611 bunx playwright test file-explorer --workers=1`.
