FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS builder
WORKDIR /app
COPY . .
# Match the API image's filtered, frozen install; the handler bundles every
# dependency, so the runtime image carries no node_modules.
RUN --mount=type=cache,target=/root/.bun/install/cache \
    BUN_INSTALL_GLOBAL_STORE=0 bun install --filter @stll/skill-runner --frozen-lockfile --ignore-scripts --network-concurrency=8
RUN bun build apps/skill-runner/src/handler.ts --target=bun --format=esm \
    --outfile /app/handler.mjs

FROM public.ecr.aws/lambda/provided:al2023-arm64@sha256:6b2f181695b24b652090f025f3706f3bc2f10c4fd08399e7b994d9c28e9f9cc4
COPY --from=builder /usr/local/bin/bun /usr/local/bin/bun
COPY docker/lambda/bootstrap.mjs /var/task/bootstrap.mjs
# The languages skills' scripts are written in: Bun (TypeScript) and Python.
RUN dnf install -y python3 && dnf clean all && rm -rf /var/cache/dnf
COPY --from=builder /app/handler.mjs /var/task/handler.mjs
COPY --chmod=755 apps/skill-runner/entrypoint.sh /usr/local/bin/skill-runner-entrypoint
ENTRYPOINT ["/usr/local/bin/skill-runner-entrypoint"]
