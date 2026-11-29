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
