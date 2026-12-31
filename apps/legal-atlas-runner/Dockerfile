# Pin to digest for supply-chain integrity (oven/bun:1.5.0-slim)
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS base
WORKDIR /app

FROM base AS install-inputs
# Preserve Bun's committed root lockfile and full workspace manifest map.
# Turbo's pruned bun.lock is a generated approximation and can drift from
# Bun's catalog/resolution semantics.
COPY . .
RUN mkdir -p /json && \
    cp bun.lock package.json /json/ && \
    for input in bunfig.toml .npmrc patches; do \
      [ ! -e "$input" ] || cp -a "$input" /json/; \
    done && \
    find apps packages -mindepth 2 -maxdepth 2 -name package.json \
      -not -path '*/node_modules/*' \
      -exec cp --parents -t /json/ {} +

FROM base AS pruner
COPY package.json .
RUN bun install -g "turbo@$(bun -p 'require("./package.json").devDependencies.turbo')"
COPY . .
RUN turbo prune @stll/legal-atlas-runner --docker

FROM base AS deps
COPY --from=install-inputs /json/ .
# The cache mount is detached after this layer, so packages must be
# materialized under /app instead of linked into the global virtual store.
RUN --mount=type=cache,target=/root/.bun/install/cache \
    BUN_INSTALL_GLOBAL_STORE=0 bun install --filter @stll/legal-atlas-runner --production --frozen-lockfile --ignore-scripts --network-concurrency=8

FROM deps AS builder
ENV NODE_ENV=production
COPY --from=pruner /app/out/full/ .
RUN bun --filter @stll/legal-atlas-runner build
RUN bun apps/legal-atlas-runner/dist/index.js smoke
# Case-law ingestion starts the PDF parser as a subprocess from
# $STELLA_WORKER_DIR (the retention check projects publisher PDFs through it),
# so the image ships it the way the API image does. The smoke feeds it bytes
# that are no PDF: exit 65 is the parser's refusal, so the bundle started and
# loaded its parser; any other exit is a broken worker.
RUN bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --public-path /app/dist/workers/ --outdir dist/workers \
      --entry-naming pdf-worker.js \
      apps/api/src/lib/files/pdf-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --public-path /app/dist/workers/ --outdir dist/workers \
      --entry-naming docx-parser-worker.js \
      apps/api/src/lib/file-scan/docx-parser-worker.ts
# hadolint ignore=DL4006
RUN status=0; printf 'not a pdf' | bun dist/workers/pdf-worker.js text-pages >/dev/null 2>&1 || status=$?; [ "$status" -eq 65 ] || { echo "ERROR: pdf worker smoke exited $status, expected 65" >&2; exit 1; }
RUN bun -e 'import { serialize } from "node:v8"; const p = serialize({ id: 1, op: "extractDocxText", docxBytes: new Uint8Array([1,2,3]) }); const h = new Uint8Array(4); new DataView(h.buffer).setUint32(0, p.byteLength, false); const proc = Bun.spawn(["bun", "dist/workers/docx-parser-worker.js"], { stdin: new Blob([h, p]), stdout: "pipe", stderr: "pipe" }); const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer()); const code = await proc.exited; if (code !== 0 || out.byteLength < 8) { console.error("ERROR: docx worker smoke failed", code, out.byteLength); process.exit(1); }'
RUN DATABASE_URL=postgres://smoke:smoke@localhost:5432/smoke \
    S3_ENDPOINT=http://localhost \
    S3_BUCKET=smoke \
    S3_REGION=eu-central-1 \
    bun apps/legal-atlas-runner/dist/index.js run eu-ecj-refetch --help
# hadolint ignore=DL4006
RUN out=$(DATABASE_URL=postgres://smoke:smoke@localhost:5432/smoke \
            S3_ENDPOINT=http://localhost \
            S3_BUCKET=smoke \
            S3_REGION=eu-central-1 \
            bun apps/legal-atlas-runner/dist/index.js run case-law-ingest __smoke__ 2>&1 || true); \
    echo "$out"; \
    echo "$out" | grep -q 'Unknown adapter: __smoke__' \
      || { echo "ERROR: case-law ingestion entrypoint smoke failed" >&2; exit 1; }

FROM base AS runner
ENV NODE_ENV=production
RUN groupadd --system --gid 1001 stella && \
    useradd --system --uid 1001 --gid stella --no-create-home stella
COPY --chown=stella:stella --from=builder /app/apps/legal-atlas-runner/dist/index.js /app/legal-atlas.js
COPY --chown=stella:stella --from=builder /app/apps/legal-atlas-runner/dist/index.js.map /app/legal-atlas.js.map
COPY --chown=stella:stella --from=builder /app/apps/legal-atlas-runner/dist/eu-ecj-refetch.js /app/eu-ecj-refetch.js
COPY --chown=stella:stella --from=builder /app/apps/legal-atlas-runner/dist/eu-ecj-refetch.js.map /app/eu-ecj-refetch.js.map
COPY --chown=stella:stella --from=builder /app/dist/workers/ /app/dist/workers/
# Where stella resolves its subprocess workers (see the pdf worker above).
ENV STELLA_WORKER_DIR=/app/dist/workers
WORKDIR /app
USER stella
ENTRYPOINT ["bun", "/app/legal-atlas.js"]
CMD ["--help"]
