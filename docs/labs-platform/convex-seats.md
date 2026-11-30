# Class seats on Convex + the single-container image

Seats (class code → model key) can live in Convex instead of a JSON file, so the same codes
work whether workspaces run on a VPS, on a student laptop, or elsewhere.

## Convex backend (`/convex`)
- `seats:redeem {code}` — student-facing; returns `{ok, id, label, key}`. Global throttle:
  30 wrong codes/minute across everyone (Convex cannot see client IPs).
- `seats:add | list | get | remove | sweepMisses` — admin; every call needs `secret` = the
  deployment's `ADMIN_SECRET`.

Setup (real deployment): `npx convex login && npx convex dev --once`, then
`npx convex env set ADMIN_SECRET <long random>`; `npx convex deploy` for production.
Put the deployment URL in `CONVEX_URL` (and `CONVEX_ADMIN_SECRET` where you manage seats).
Local test backend, no account: `CONVEX_AGENT_MODE=anonymous npx convex dev` (port 3210).

Load seats exactly as before: `scripts/seats.ts` talks to the API admin routes, which use
Convex whenever `CONVEX_URL` is set. Keys are stored in Convex in plaintext (see known gaps).
The dashboard's "Replace key" (`POST /api/dash/seats/:id/key`) calls the `seats:setKey` mutation: after pulling this change run `npx convex deploy` so the deployment has it (creating, revoking and expiry need nothing new).

## Single-container image (`images/lab-local`)
`docker build -f images/lab-local/Dockerfile -t rarefyu/lab-local:dev .` (needs `rarefyu/base-lab:dev`).
Web UI + API + terminals + opencode/claude behind Caddy on one port (`LAB_PORT`, default 3000).
The container is the isolation boundary, so the API runs `DRIVER=local` inside it as the
non-root `student` user. `SEATS_REQUIRED=1` by default.

    docker run -d -p 3000:3000 -e CONVEX_URL=https://<deployment>.convex.cloud \
      -v lab-data:/data rarefyu/lab-local:dev

Verified (local Convex + real container + headed browser): wrong code → 403, right code →
workspace with `auth.json` 0600 and "Agent ready · muse-spark-1.3-contributor", same code resumes.

## Seat lifecycle (#63)
`seats` rows carry optional `expiresAt` (epoch ms; rows without it count as created + 24 h), `revokedAt` and `batch`
(indexed `by_batch`). `redeem` refuses revoked/expired codes with `reason: "revoked" | "expired"` using the server clock
(never a client-supplied time). New mutations: `revoke` (by ids, batch or all; idempotent, wipes `key`) and `setExpiry`; `add`
now takes `expiresAt` and `batch`; `get`/`list` return the lifecycle fields (`list` never returns a key). The API's seat store
(`apps/api/src/seats.ts`) is the only caller, and `tests/seat-store-contract.ts` runs the same lifecycle checks against the file
backend (always) and a real Convex backend (`seats-convex.test.ts`, when `CONVEX_URL_TEST` is set; it revokes all seats of that
deployment, so use a scratch one). Redeploy the Convex functions (`bunx convex deploy`) before the API that needs them.

## Known gaps
- Image is 2.77 GB: slim it before asking 60 students to pull it.
- (Fixed) Sessions now persist to `${DATA_DIR}/sessions.json` and reload before the reconciler
  runs, so an API/container restart keeps workspaces. Verified with `docker restart`.
- Keys are plaintext in Convex and readable by the student who owns them; use per-student,
  revocable keys and rotate after class.
- On hosts with ufw, containers cannot reach a Convex backend on the host (hosted Convex is fine).
- Nothing yet to distribute: launcher scripts (`start.sh` / `start.ps1`), registry publish.
