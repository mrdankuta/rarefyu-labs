# RarefyU Labs

Zero-install course sandbox for developers and agents. One URL per course:
guided steps, editor, terminals, file manager, browser preview, project
selector — running on one ordinary VPS: a hardened Docker + gVisor container per student.

Spec: `docs/labs-platform/spec.md` · Plan: `docs/labs-platform/plan.md` ·
PRD: issue #1 · Slices: issues #2–#11.

## Quickstart (slice 1 skeleton)

```sh
bun install
bun run build
bun run test

# production deploy on a fresh VPS: see infra/RUNBOOK.md
sudo ./infra/provision-vps.sh && docker compose -f infra/compose.yaml up -d --build

# dev servers (no Docker needed)
bun run dev:api   # :3000  -> /healthz
bun run dev:web   # :5173  -> workspace shell placeholder
```

Copy `.env.example` to `.env` before anything that touches Postgres or auth.
Prefer your own machine? `scripts/labs-local.sh` runs the same lab in Docker (see `docs/labs-platform/local-run.md`).

Dev defaults to `DRIVER=local` (host processes, no isolation). Try containers
with `DRIVER=docker bun run dev:api` after `docker build -t rarefyu/base-lab:dev images/base-lab`.
Official lesson grading is off unless you start the API with `GRADING_ENABLED=1`; checks then run only in a throwaway no-network sandbox container (see docs/labs-platform/vps-deploy-notes.md).
No KVM / nested virtualization is needed anywhere.
