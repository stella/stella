FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS bun
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS node
FROM rust:1.100.1-bookworm@sha256:ee8a3230f0354f37138a93947f3e75893448215e160623e125340aa2da114b1d AS tools

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx
ENV RUSTUP_TOOLCHAIN=1.100.1
# hadolint ignore=DL3008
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
RUN bun build --target=bun --external @tanstack/ai-persistence --outdir .audit-build/api apps/api/src/server.ts
RUN bun --filter @stll/desktop build:view
# hadolint ignore=DL3003
RUN cd apps/desktop/src-tauri && cargo fetch --locked && cargo build --locked
RUN bun --cwd apps/api run ocr:fetch-models
RUN node_modules/.bin/playwright install --with-deps chromium
RUN ln -s /app /src

WORKDIR /src

CMD ["bash"]
