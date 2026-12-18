FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS builder
WORKDIR /app
COPY . .
# Match the API image's filtered, frozen install; materialize dependencies so
# the runtime image does not depend on the build cache's virtual store.
RUN --mount=type=cache,target=/root/.bun/install/cache \
    BUN_INSTALL_GLOBAL_STORE=0 bun install --filter @stll/visual-preview --frozen-lockfile --ignore-scripts --network-concurrency=8
RUN bun build apps/visual-preview/src/handler.ts --target=node --format=esm \
    --external playwright-core --outfile /app/handler.mjs
RUN mkdir -p /runtime/node_modules && cp -RL node_modules/playwright-core /runtime/node_modules/
ADD --checksum=sha256:b6874fc0d7af15e16a15ef1b73177731f698c296c73d26aa4a90840c0777a338 \
    https://github.com/Sparticuz/chromium/releases/download/v153.0.0/chromium-v153.0.0-pack.arm64.tar /chromium.tar
RUN mkdir -p /chromium && tar -xf /chromium.tar -C /chromium

FROM public.ecr.aws/lambda/nodejs:26.2026.12.17.23-arm64@sha256:9af39237812e88d3026f51689ada2c64143a2b90fb928642b408a4423b892ecc
# Lambda image tags encode the build date. Check the runtime they actually ship.
RUN --mount=type=bind,source=.node-version,target=/tmp/node-version \
    /var/lang/bin/node -e 'const min = require("node:fs").readFileSync("/tmp/node-version", "utf8").trim(); \
      const version = process.versions.node; \
      require("node:assert")(/^26[.][0-9]+[.][0-9]+$/.test(version) && version.localeCompare(min, "en", {numeric:true}) >= 0, version)'
COPY --from=builder /chromium /opt/chromium
COPY --from=builder /app/handler.mjs /var/task/handler.mjs
COPY --from=builder /runtime/node_modules /var/task/node_modules
CMD ["handler.handler"]
