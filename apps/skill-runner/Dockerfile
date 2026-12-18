FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS builder
WORKDIR /app
COPY . .
# Match the API image's filtered, frozen install; the handler bundles every
# dependency, so the runtime image carries no node_modules.
RUN --mount=type=cache,target=/root/.bun/install/cache \
    BUN_INSTALL_GLOBAL_STORE=0 bun install --filter @stll/skill-runner --frozen-lockfile --ignore-scripts --network-concurrency=8
RUN bun build apps/skill-runner/src/handler.ts --target=node --format=esm \
    --outfile /app/handler.mjs

FROM public.ecr.aws/lambda/nodejs:26.2026.12.17.23@sha256:30e333f66b1187d917402c75946443d434c4a644cfcdeaae3971e9bdc9c9d2c1
RUN --mount=type=bind,source=.node-version,target=/tmp/node-version \
    --mount=type=bind,source=scripts/node-runtime.ts,target=/tmp/node-runtime.ts \
    /var/lang/bin/node /tmp/node-runtime.ts
# The languages skills' scripts are written in: Bun (TypeScript) and Python.
RUN dnf install -y python3 && dnf clean all && rm -rf /var/cache/dnf
COPY --from=builder /usr/local/bin/bun /usr/local/bin/bun
COPY --from=builder /app/handler.mjs /var/task/handler.mjs
COPY --chmod=755 apps/skill-runner/entrypoint.sh /usr/local/bin/skill-runner-entrypoint
ENTRYPOINT ["/usr/local/bin/skill-runner-entrypoint"]
CMD ["handler.handler"]
