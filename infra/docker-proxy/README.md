# docker-proxy

Filtering proxy for the Docker Engine API (spec #67). The only holder of `/var/run/docker.sock` in the compose stack;
the api talks to it through `DOCKER_HOST`. Policy table, deploy order, verification and rollback:
`docs/labs-platform/vps-deploy-notes.md`, section "Docker socket proxy".

- `src/policy.ts`: pure allow-list (what is allowed, field by field)
- `src/server.ts`: HTTP framing, hijack/streaming passthrough, canonical re-serialisation
- `src/main.ts`: env config; `src/healthcheck.ts`: container healthcheck
- Tests: `bun test infra/docker-proxy` (fake upstream engine, no Docker needed); the real-engine contract lives in `apps/api/tests/driver.docker-proxy.test.ts`.
