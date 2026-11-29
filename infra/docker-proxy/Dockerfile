# Docker socket proxy (spec #67). Same pinned Bun base as the api image; no packages are installed, the proxy is
# plain TypeScript on Bun built-ins. Build context is the repo root: docker build -f infra/docker-proxy/Dockerfile .
FROM oven/bun:1.4.5-slim
WORKDIR /app
COPY infra/docker-proxy/src ./src
# The socket directory is created here so a fresh named volume inherits bun:bun ownership.
RUN mkdir -p /run/docker-proxy && chown bun:bun /run/docker-proxy && chmod 750 /run/docker-proxy
USER bun
CMD ["bun", "/app/src/main.ts"]
