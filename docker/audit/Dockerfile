FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS bun
FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS node
FROM rust:1.100.0-bookworm@sha256:75d26c23c24cc6ea1cdabf0714a6bff8fd7bf3248716043fd7ae86dac7f41b94 AS tools

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx
ENV RUSTUP_TOOLCHAIN=1.100.0
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl git python3 pkg-config libwebkit2gtk-4.1-dev \
      librsvg2-dev libayatana-appindicator3-dev patchelf \
    && rm -rf /var/lib/apt/lists/*

# Keep source, tests, toolchains and development dependencies for offline work.
# Resolve submodules from a full Git clone, then omit Git metadata from the image.
FROM tools AS install-inputs
COPY . /app
WORKDIR /app
RUN GIT_TERMINAL_PROMPT=0 git -c credential.helper= -c protocol.allow=never \
      -c protocol.https.allow=always submodule update --init --recursive \
    && find /app -name .git -prune -exec rm -rf {} +

FROM tools
COPY --from=install-inputs /app /app
WORKDIR /app
RUN BUN_INSTALL_GLOBAL_STORE=0 bun install --frozen-lockfile --ignore-scripts --network-concurrency=8
RUN bun scripts/ci-generated-sources.ts prepare
RUN bun --filter @stll/api build && bun --filter @stll/collab build && bun --filter @stll/web build
RUN bun build --target=bun --outdir .audit-build/api apps/api/src/server.ts
RUN bun --filter @stll/desktop build:view
RUN cd apps/desktop/src-tauri && cargo fetch --locked && cargo build --locked
RUN bun --cwd apps/api run ocr:fetch-models
RUN node_modules/.bin/playwright install --with-deps chromium
RUN ln -s /app /src

WORKDIR /src

CMD ["bash"]
