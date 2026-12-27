FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS builder
WORKDIR /app
COPY . .
# Match the API image's filtered, frozen install; the handler bundles every
# dependency, so the runtime image carries no node_modules.
RUN --mount=type=cache,target=/root/.bun/install/cache \
    BUN_INSTALL_GLOBAL_STORE=0 bun install --filter @stll/skill-runner --frozen-lockfile --ignore-scripts --network-concurrency=8
RUN bun build apps/skill-runner/src/handler.ts --target=bun --format=esm \
    --outfile /app/handler.mjs

FROM public.ecr.aws/lambda/provided:al2023-arm64@sha256:87fa2d8d5dd053118eca3762b14764beb05847461b56e7b8eb4670b2ea365f0f
COPY --from=builder /usr/local/bin/bun /usr/local/bin/bun
COPY scripts/lambda/bootstrap.ts /var/task/bootstrap.ts
# The languages skills' scripts are written in: Bun (TypeScript) and Python.
# hadolint ignore=DL3041
RUN dnf install -y python3 && dnf clean all && rm -rf /var/cache/dnf
COPY --from=builder /app/handler.mjs /var/task/handler.mjs
COPY --chmod=755 apps/skill-runner/entrypoint.sh /usr/local/bin/skill-runner-entrypoint
ENTRYPOINT ["/usr/local/bin/skill-runner-entrypoint"]
