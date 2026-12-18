FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS builder
WORKDIR /app
COPY . .
# Match the API image's filtered, frozen install; materialize dependencies so
# the runtime image does not depend on the build cache's virtual store.
RUN --mount=type=cache,target=/root/.bun/install/cache \
    BUN_INSTALL_GLOBAL_STORE=0 bun install --filter @stll/visual-preview --frozen-lockfile --ignore-scripts --network-concurrency=8
RUN bun build apps/visual-preview/src/handler.ts --target=bun --format=esm \
    --external playwright-core --outfile /app/handler.mjs
RUN mkdir -p /runtime/node_modules && cp -RL node_modules/playwright-core /runtime/node_modules/
ADD --checksum=sha256:b6874fc0d7af15e16a15ef1b73177731f698c296c73d26aa4a90840c0777a338 \
    https://github.com/Sparticuz/chromium/releases/download/v153.0.0/chromium-v153.0.0-pack.arm64.tar /chromium.tar
RUN mkdir -p /chromium && tar -xf /chromium.tar -C /chromium

# The Chromium helper detects Amazon Linux through managed Node runtime names.
# Provision its AL2023 libraries explicitly for the custom runtime.
RUN mkdir /al2023 && bun -e 'await Bun.write("/al2023.tar", require("node:zlib").brotliDecompressSync(await Bun.file("/chromium/al2023.tar.br").bytes()))' && tar -xf /al2023.tar -C /al2023 && rm /chromium/al2023.tar.br

FROM public.ecr.aws/lambda/provided:al2023-arm64@sha256:6b2f181695b24b652090f025f3706f3bc2f10c4fd08399e7b994d9c28e9f9cc4
COPY --from=builder /usr/local/bin/bun /usr/local/bin/bun
COPY docker/lambda/bootstrap.mjs /var/task/bootstrap.mjs
COPY --from=builder /al2023 /opt/al2023
ENV LD_LIBRARY_PATH="/opt/al2023/lib:${LD_LIBRARY_PATH}" FONTCONFIG_PATH=/tmp/fonts HOME=/tmp
COPY --from=builder /chromium /opt/chromium
COPY --from=builder /app/handler.mjs /var/task/handler.mjs
COPY --from=builder /runtime/node_modules /var/task/node_modules
ENTRYPOINT ["/usr/local/bin/bun", "/var/task/bootstrap.mjs"]
