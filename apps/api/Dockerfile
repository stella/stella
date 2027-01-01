# Pin to digest for supply-chain integrity (oven/bun:1.5.0-slim)
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS base
WORKDIR /app
# BEGIN GENERATED INSTALL TOOLING
COPY packages/scripts/src/child-exit-status.ts packages/scripts/src/child-exit-status.ts
COPY packages/sha256/src/bun.ts packages/sha256/src/bun.ts
COPY scripts/ci-install-store.ts scripts/ci-install-store.ts
COPY scripts/ci-install.ts scripts/ci-install.ts
# END GENERATED INSTALL TOOLING

FROM base AS install-inputs
# Preserve Bun's committed root lockfile and full workspace manifest map.
# Turbo's pruned bun.lock is a generated approximation and can drift from
# Bun's catalog/resolution semantics.
COPY . .
# A context cloned without submodules (Railway) gets the template-pack content
# at the pinned commit; a context that carries it is left untouched.
RUN bun scripts/fetch-template-packs-content.ts
RUN mkdir -p /json && \
    cp bun.lock package.json /json/ && \
    for input in bunfig.toml .npmrc patches; do \
      [ ! -e "$input" ] || cp -a "$input" /json/; \
    done && \
    find apps packages -mindepth 2 -maxdepth 2 -name package.json \
      -not -path '*/node_modules/*' \
      -exec cp --parents -t /json/ {} +

# Prune the monorepo for the API image entrypoints.
FROM base AS pruner
COPY package.json .
# Each install keeps its download cache inside its own step and drops it
# there, so no layer carries it. Railway rejects cache mounts without a
# service-specific id, which a template cannot know.
RUN BUN_INSTALL_CACHE_DIR=/tmp/bun-install-cache \
    bun scripts/ci-install.ts /tmp/pruner-install.log -g "turbo@$(bun -p 'require("./package.json").devDependencies.turbo')" && \
    rm -rf /tmp/bun-install-cache
COPY . .
RUN turbo prune @stll/api @stll/collab @stll/legal-atlas-runner --docker

# Install dependencies using only package manifests (cached layer)
FROM base AS deps
COPY --from=install-inputs /json/ .
# The download cache is dropped after this step, so packages must be
# materialized under /app instead of linked into the global virtual store.
RUN BUN_INSTALL_CACHE_DIR=/tmp/bun-install-cache \
    BUN_INSTALL_GLOBAL_STORE=0 bun scripts/ci-install.ts /tmp/deps-install.log --filter @stll/api --filter @stll/collab --filter @stll/legal-atlas-runner --frozen-lockfile --ignore-scripts --network-concurrency=8 && \
    rm -rf /tmp/bun-install-cache

# Copy source code and compile the API to a Bun binary.
#
# NODE_ENV must be set before the first `bun build`: Bun inlines direct
# `process.env.NODE_ENV` reads (dependencies included) at bundle time, and
# inlines "development" when it is unset. Every bundle is also built with
# `--define __STELLA_RELEASE__=true`, so a published artifact refuses local
# development access whatever its runtime environment says. Every bundle is
# minified with --keep-names: error tags and logs read class and function
# names, which plain --minify renames.
FROM deps AS builder
ARG TARGETARCH
ENV NODE_ENV=production
COPY --from=pruner /app/out/full/ .
# Generator inputs outside the pruned API workspace graph.
COPY --from=install-inputs /app/apps/web/src/fonts.css /app/apps/web/src/fonts.css
COPY --from=install-inputs /app/apps/web/src/i18n/namespaces/ /app/apps/web/src/i18n/namespaces/
COPY --from=install-inputs /app/apps/web/src/i18n/namespaces.json /app/apps/web/src/i18n/namespaces.json
COPY --from=install-inputs /app/packages/scripts/src/i18n-namespaces.ts /app/packages/scripts/src/i18n-namespaces.ts
COPY --from=install-inputs /app/apps/web/public/fonts/ /app/apps/web/public/fonts/
COPY --from=install-inputs /app/scripts/generated-artifacts.ts /app/scripts/generated-artifacts.ts
RUN bun apps/api/scripts/generate-mcp-app-contracts.ts && bun packages/mcp-apps/scripts/build-mcp-apps.ts
# The capability runtime derives its catalog from the handler graph, which
# embeds the MCP App bundles built above and validates the API environment
# when it loads. The committed example environment supplies static
# validation defaults; no runtime configuration enters the derived catalog.
# hadolint ignore=SC2209
RUN NODE_ENV=test bun --env-file=apps/api/.env.example apps/api/scripts/generate-capability-runtime.ts
# Compile on the runner architecture. Both services use the image's pinned Bun runtime.
# The API loads the separately bundled sanctions and recording workers from disk.
RUN bun build --compile --aot --no-compile-runtime --aot-allow-code-from-disk \
    --define __STELLA_RELEASE__=true \
    --minify \
    --keep-names \
    --no-compile-autoload-dotenv \
    --no-compile-autoload-bunfig \
    --asset apps/api/scripts/__fixtures__/case-law \
    --asset apps/api/src/handlers/visual-sandbox/fixtures/showcase/change-of-control-exposure.html \
    --outfile /app/bundles/server.aot \
    apps/api/src/server.ts
# JavaScript bundles use absolute asset paths because the runner starts in
# /app/apps/api. Long-running worker bundles also ship stripped source maps.
# Dedicated Hocuspocus collaboration service. The infrastructure runs it from
# the same immutable image with command override ["/app/collab"], through the
# apps/api/docker/collab launcher.
RUN bun build --compile --aot --no-compile-runtime \
    --define __STELLA_RELEASE__=true \
    --minify \
    --keep-names \
    --no-compile-autoload-dotenv \
    --no-compile-autoload-bunfig \
    --outfile /app/bundles/collab.aot \
    apps/collab/src/index.ts
# Operator scripts and the image smoke probes build together with
# --splitting: code they share ships once, as /app/chunk-*.js, instead of once
# per script. Each script lands at /app/<source name>.js and runs on the
# image's Bun. A script that another bundled module imports would move into a
# shared chunk, where its `import.meta.main` block never runs, so shared code
# lives in a separate module (see replay-tick-command.ts).
#
# Scripts that need the API env (database, corpus bucket) run as one-off tasks
# on the API task definition, with a command override:
# - backfill-case-law-slugs.js: assigns public slugs to legacy case-law rows
#   that predate slug-at-ingest.
#     ["bun", "/app/backfill-case-law-slugs.js"]
# - backfill-document-citations.js: looks up the citations of stored documents
#   that still wait for them; reports without writing until `--write`. A run
#   that was held or stopped goes on with `--after` and its last cursor.
#     ["bun", "/app/backfill-document-citations.js", "--write"]
#     ["bun", "/app/backfill-document-citations.js", "--write", "--after", "<entity-id>"]
# - seed-usage-policies.js: deployment-owned usage policy configuration; run
#   explicitly after migrations.
#     ["bun", "/app/seed-usage-policies.js"]
# - replay-provider-events.js: replays one stored hosted-usage provider event
#   at a time with the API task's database credentials. --apply requires
#   --requested-by (a claimed operator label) and --reason. The replay
#   performer is the ECS task ARN; metadata resolution must succeed.
#     ["bun", "/app/replay-provider-events.js"]
# - replay-case-law-source.js: re-parses stored raw sources with the current
#   parsers and, when asked, withdraws a stored document that no longer parses.
#     ["bun", "/app/replay-case-law-source.js", "--adapter", "eu-ecj"]
# - reread.js: checks a sealed list against stored source material.
#     ["bun", "/app/reread.js", "report", "--run", "<uuid>"]
# - review-account.js: restricted review account commands. `provision`
#   creates the account, its organization and owner membership;
#   `set-password` reads the password from standard input.
#     ["bun", "/app/review-account.js", "provision"]
#     ["bun", "/app/review-account.js", "set-password"]
# - partner-oauth-client.js: partner OAuth client commands (a hosted assistant
#   without dynamic client registration). The secret is minted on the
#   operator's machine (`bun run oauth:partner-client-secret`); only its digest
#   comes here.
#     ["bun", "/app/partner-oauth-client.js", "create", "--name", "...",
#      "--redirect-uri", "https://...", "--secret-sha256", "..."]
#     ["bun", "/app/partner-oauth-client.js", "rotate", "--client-id", "...",
#      "--secret-sha256", "..."]
#     ["bun", "/app/partner-oauth-client.js", "disable", "--client-id", "..."]
# - replay-tick.js: one bounded, load-aware background replay tick; enrolment
#   is reviewed in code.
# - import-cz-us-roster.js: weekly Czech Constitutional Court roster import
#   and load-aware relink.
# - eu-completion-tick.js, eu-completion-control.js: bounded EU completion
#   ticks and operator controls.
# - redact-case-law-decision.js, case-law-raw-layout.js: case-law erasure and
#   raw-storage passes. They delete from the documents bucket, which the API
#   task's role may.
#     ["bun", "/app/redact-case-law-decision.js", "<decision id>", "<reason>"]
#     ["bun", "/app/case-law-raw-layout.js", "sweep-legacy", "--source", "<id>"]
# - decision-analysis-candidates.js, decision-analysis-input.js,
#   decision-analysis-save.js: the decision-analysis pass. Their database login
#   is overridden per task to the analysis writer role through
#   CASE_LAW_ANALYSIS_DATABASE_URL.
#     ["bun", "/app/decision-analysis-candidates.js", "--country", "CZE"]
#     ["bun", "/app/decision-analysis-input.js", "--ids-file", "/tmp/ids.txt"]
#     ["bun", "/app/decision-analysis-save.js", "--input", "/tmp/analyses.json"]
# - repair-publisher-absent-text.js, repair-cz-ns-court.js,
#   repair-court-identity.js: one-shot repairs of rows an earlier write path
#   produced; each reports without writing until `--apply`.
#     ["bun", "/app/repair-publisher-absent-text.js", "--apply"]
#     ["bun", "/app/repair-cz-ns-court.js", "--apply"]
#     ["bun", "/app/repair-court-identity.js", "--apply", "--source", "cz-regional"]
# - classify-citations.js: citation polarity pass. `--recheck` re-reads a
#   language's labelled citations against the rule tier and tightens a label
#   only towards a more severe reading, which is the pass to run after new
#   negative rules are seeded.
#     ["bun", "/app/classify-citations.js", "--recheck", "--language", "cs"]
# - apply-reviewed-citation-labels.js: stores reviewed citation polarities and
#   applies them to the current citation rows; reports without writing until
#   `--apply`.
#     ["bun", "/app/apply-reviewed-citation-labels.js", "--file", "/tmp/labels.json",
#      "--results", "/tmp/results.jsonl", "--apply"]
# - corpus-generation.js: corpus generation registry: status, register, the
#   serving flip, which checks the target's indexes on the search endpoint
#   first, and retire, which deletes a retired generation's engine indexes
#   and projection history; reports without writing until `--apply`.
#     ["bun", "/app/corpus-generation.js", "serve", "--family", "case_law", "--generation", "<generation>"]
#     ["bun", "/app/corpus-generation.js", "retire", "--family", "case_law", "--generation", "<generation>"]
# - corpus-snippet-compare.js: read-only snippet comparison over the serving
#   corpus index. It reads its query set from a JSON file, so the committed
#   sample ships next to the bundle.
#     ["bun", "/app/corpus-snippet-compare.js",
#      "--queries", "/app/corpus-snippet-compare.sample.json",
#      "--out-dir", "/tmp/snippets"]
# - advance-provision-extraction-revision.js: registers a provision extraction
#   revision tuple from the extraction worker build and advances the
#   jurisdiction to it in one transaction; reports without writing until
#   `--apply`.
#     ["bun", "/app/advance-provision-extraction-revision.js", "--jurisdiction", "CZE",
#      "--revision", "<n>", "--min-current", "<m>", "--engine-input-digest", "<hex>",
#      "--profile-digest", "<hex>", "--projection-revision", "<k>", "--apply"]
#
# Better Auth migration rehearsal, run on the isolated clone task:
# - better-auth-migration-audit.js: accepts only a database credential plus a
#   private tmpfs baseline path; stdout is a redacted JSON report.
#     ["bun", "/app/better-auth-migration-audit.js", "pre-migration",
#      "--baseline", "/tmp/better-auth-baseline.json", "--identity-map",
#      "/tmp/better-auth-identity-map.json", "--oauth-base-url",
#      "https://api.stll.app"]
#   A restored copy of the current database needs neither file:
#     ["bun", "/app/better-auth-migration-audit.js", "restored-copy"]
# - better-auth-microsoft-identity-map.js: trusted Microsoft identity-map
#   derivation. It reads stored ID tokens only inside the isolated task and
#   writes the verified sub-to-oid map to the task's private tmpfs without
#   logging identity values.
# - better-auth-17-backfill.js: bounded bridge backfill. It reproduces the
#   private baseline before mutating and runs the post-backfill audit before
#   succeeding.
# - database-census.js: whole-database census (counts, digests, foreign-key
#   orphans) recorded before a migration rehearsal and compared after it.
# - better-auth-sign-in-replay.js: replays stored sign-ins and sessions against
#   a migrated database with the provider served locally; counts only.
#
# SK ÚS raw completion runs as its own one-off task with a scoped login rather
# than inside the API task; it reports without writing until `--apply`:
#     ["bun", "/app/complete-sk-us-raw.js", "--checkpoint", "/tmp/sk-us.json"]
#
# A bulk case-law transform part loads as its own one-off task on the migrate
# task definition; it surveys without writing until `--apply`, and resumes
# from its ledger when run again:
#     ["bun", "/app/load-bulk-case-law-part.js", "--bucket", "<bucket>",
#      "--extract-prefix", "<prefix/>", "--output-prefix", "<prefix/>",
#      "--part", "<part>", "--source-id", "<uuid>"]
#
# The documents a source publishes twice are linked, or unlinked, the same way:
# it counts without writing until `--apply`, and resumes when run again:
#     ["bun", "/app/link-source-twins.js", "--bucket", "<bucket>",
#      "--pairs-key", "<key>", "--pairs-sha256", "<sha256>",
#      "--source-id", "<uuid>"]
#
# The Slovak court index runs as three one-off tasks on a task definition of
# its own. The walk is kept under one prefix of the legal-corpus bucket, so it
# outlives its task; the load and the linking write only with `--apply`, record
# by record as the database's load allows, and go on when run again:
#     ["bun", "/app/sk-court-index-report.js", "--prefix", "<prefix/>", "--walk"]
#     ["bun", "/app/sk-court-index-load.js", "--prefix", "<prefix/>"]
#     ["bun", "/app/link-superseded-index-decisions.js"]
#
# The image smoke probes run in the verification stage below, on the runner
# filesystem, so their native addons and WASM load from the same sidecar
# layout as the scripts: image-smoke.js initializes the anonymize and QuickJS
# runtimes plus the embedded file signatures, worker bundles, OCR model;
# image-smoke-model-ingress.js exercises the model guard.
RUN bun build \
    --define __STELLA_RELEASE__=true \
    --minify \
    --keep-names \
    --target bun \
    --splitting \
    --outdir /app/bundles \
    --public-path /app/ \
    --entry-naming "[name].js" \
    --chunk-naming "chunk-[hash].js" \
    apps/api/src/scripts/backfill-case-law-slugs.ts \
    apps/api/scripts/backfill-document-citations.ts \
    apps/api/scripts/seed-usage-policies.ts \
    apps/api/scripts/replay-provider-events.ts \
    apps/api/src/scripts/better-auth-migration-audit.ts \
    apps/api/src/scripts/better-auth-microsoft-identity-map.ts \
    apps/api/src/scripts/better-auth-17-backfill.ts \
    apps/api/src/scripts/database-census.ts \
    apps/api/src/scripts/better-auth-sign-in-replay.ts \
    apps/api/src/scripts/replay-case-law-source.ts \
    apps/api/scripts/reread.ts \
    apps/api/src/scripts/review-account.ts \
    apps/api/src/scripts/partner-oauth-client.ts \
    apps/api/src/scripts/replay-tick.ts \
    apps/api/src/scripts/import-cz-us-roster.ts \
    apps/api/src/scripts/eu-completion-tick.ts \
    apps/api/src/scripts/eu-completion-control.ts \
    apps/api/src/scripts/redact-case-law-decision.ts \
    apps/api/src/scripts/plan-decision-body-restoration.ts \
    apps/api/src/scripts/case-law-raw-layout.ts \
    apps/api/src/scripts/complete-sk-us-raw.ts \
    apps/api/src/scripts/load-bulk-case-law-part.ts \
    apps/api/src/scripts/link-source-twins.ts \
    apps/api/src/scripts/sk-court-index-report.ts \
    apps/api/src/scripts/sk-court-index-load.ts \
    apps/api/src/scripts/link-superseded-index-decisions.ts \
    apps/api/src/scripts/decision-analysis-candidates.ts \
    apps/api/src/scripts/decision-analysis-input.ts \
    apps/api/src/scripts/decision-analysis-save.ts \
    apps/api/src/scripts/repair-publisher-absent-text.ts \
    apps/api/src/scripts/repair-cz-ns-court.ts \
    apps/api/src/scripts/repair-court-identity.ts \
    apps/api/scripts/classify-citations.ts \
    apps/api/src/scripts/apply-reviewed-citation-labels.ts \
    apps/api/src/scripts/corpus-generation.ts \
    apps/api/src/scripts/corpus-snippet-compare.ts \
    apps/api/src/scripts/drain-pending-online-units.ts \
    apps/api/src/scripts/advance-provision-extraction-revision.ts \
    apps/api/src/scripts/image-smoke-model-ingress.ts \
    apps/api/src/scripts/image-smoke.ts
# Dedicated durable document-processing worker. Deploy the same image with
# command override ["bun", "/app/document-processing-worker.js"]. OCR runs
# in-image through the isolated local ONNX worker.
RUN bun build \
    --define __STELLA_RELEASE__=true \
    --minify \
    --keep-names \
    --target bun \
    --sourcemap=linked \
    --outdir /app/bundles \
    --public-path /app/ \
    --entry-naming document-processing-worker.js \
    apps/api/src/scripts/document-processing-worker.ts && \
    bun apps/api/scripts/strip-source-map-content.ts /app/bundles/document-processing-worker.js.map
# Dedicated file-derivative worker (PDF previews and thumbnails). Deploy the
# same image with command override ["bun", "/app/file-derivative-worker.js"].
RUN bun build \
    --define __STELLA_RELEASE__=true \
    --minify \
    --keep-names \
    --target bun \
    --sourcemap=linked \
    --outdir /app/bundles \
    --public-path /app/ \
    --entry-naming file-derivative-worker.js \
    apps/api/src/scripts/file-derivative-worker.ts && \
    bun apps/api/scripts/strip-source-map-content.ts /app/bundles/file-derivative-worker.js.map
# Bundle the migration entrypoint so its full transitive @/api import graph is
# resolved at build time. Mirror the source directory under the bundle tree
# so its runtime `import.meta.dir`-relative migrationsFolder lookup resolves
# to /app/apps/api/drizzle after the tree is copied to /app.
RUN bun build \
    --define __STELLA_RELEASE__=true \
    --minify \
    --keep-names \
    --target bun \
    --outdir /app/bundles/apps/api/src/db \
    --public-path /app/apps/api/src/db/ \
    --entry-naming migrate.js \
    apps/api/src/db/migrate.ts
# All script bundles use --outdir so native addons can be emitted as sidecars.
# The shared bundle tree mirrors /app in the runner and is copied wholesale;
# --entry-naming preserves operator, migration, and worker entrypoint paths.
# The same-stage cp calls materialize assets reached through package symlinks
# before the cross-stage COPY.
RUN mkdir -p /app/bundles/runtime/workers && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming chat-script-worker.js \
      apps/api/src/handlers/chat/tools/execute/sandbox/script-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming sanctions-matcher-worker.js \
      apps/api/src/lib/lists/sanctions/sanctions-matcher-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming recording-reader-worker.js \
      apps/api/src/lib/recording-transcription/recording-reader-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming pdf-worker.js \
      apps/api/src/lib/files/pdf-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming document-mask-worker.js \
      apps/api/src/lib/files/document-mask-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming docx-parser-worker.js \
      apps/api/src/lib/file-scan/docx-parser-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming extraction-worker.js \
      --external @firecrawl/anydoc-linux-arm64-musl \
      --external @firecrawl/anydoc-linux-x64-musl \
      apps/api/src/lib/search/extraction-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming ocr-searchable-pdf-worker.js \
      apps/api/src/lib/ocr-searchable-pdf-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming office-evidence-worker.js \
      apps/api/src/lib/files/office-evidence-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming ocr-local-worker.js \
      apps/api/src/lib/ocr-local/ocr-local-worker.ts && \
    bun build \
      --define __STELLA_RELEASE__=true \
      --minify \
      --keep-names \
      --target bun \
      --outdir /app/bundles/runtime/workers \
      --public-path /app/runtime/workers/ \
      --entry-naming typst-renderer-worker.js \
      apps/api/src/lib/billing/invoice-pdf/typst/worker.ts && \
    cp node_modules/@silurus/ooxml/dist/xlsx_parser_bg.wasm \
      /app/bundles/runtime/workers/xlsx_parser_bg.wasm && \
    cp node_modules/@silurus/ooxml/dist/pptx_parser_bg.wasm \
      /app/bundles/runtime/workers/pptx_parser_bg.wasm && \
    cp packages/heic-decoder/generated/heic_decoder_bg.wasm \
      /app/bundles/runtime/workers/heic_decoder_bg.wasm && \
    cp packages/pst-reader/generated/pst_reader_bg.wasm \
      /app/bundles/runtime/workers/pst_reader_bg.wasm && \
    cp packages/recording-wasm/generated/recording_bg.wasm \
      /app/bundles/runtime/workers/recording_bg.wasm
# Local OCR runtime assets: the onnxruntime native binding, which the
# bundled worker resolves relative to its own location (`../bin/...`), so the
# directory must sit beside the workers. The models come from `ocr-models`.
# Materialize only this image's ONNX Runtime closure. The package contains
# binaries for every supported OS and architecture; copying its whole `bin`
# directory adds more than 200 MB of unreachable files. The materializer
# imports the same lookup manifest as the runtime image-layout test, so the
# worker and container cannot drift onto different package paths.
# hadolint ignore=DL3003
RUN cd apps/api && \
    bun src/scripts/materialize-runtime-worker-native-assets.ts \
      "$TARGETARCH" /app/runtime-onnx
RUN bun --filter @stll/legal-atlas-runner build
RUN DATABASE_URL=postgres://smoke:smoke@localhost:5432/smoke \
    S3_ENDPOINT=http://localhost \
    S3_BUCKET=smoke \
    S3_REGION=eu-central-1 \
    bun apps/legal-atlas-runner/dist/index.js run eu-ecj-refetch --help

# The pinned local OCR models, alone at the stage root. Trusted CI builds
# replace this stage with the same files from a private registry copy
# (scripts/ci-service-images.ts); every other build downloads them here.
FROM builder AS ocr-models-fetch
# hadolint ignore=DL3003
RUN cd apps/api && bun src/scripts/fetch-ocr-models.ts /ocr-models

FROM scratch AS ocr-models
COPY --from=ocr-models-fetch /ocr-models/ /

# Static CLI, pinned independently for the two API image platforms.
FROM base AS darkline
ARG TARGETARCH
ADD --checksum=sha256:881444722db4beb1c3458979cf0052f166d6c2dc053e75b08ecb3ec9c259bb17 https://github.com/anomalyco/darkline/releases/download/v1.9.17/darkline-1.9.17-linux-x64-musl.tar.gz /darkline-amd64.tar.gz
ADD --checksum=sha256:160d19d92d6dba079c1c2f16ad0d72f99f4be054435e1444f1dec8d5e92e4675 https://github.com/anomalyco/darkline/releases/download/v1.9.17/darkline-1.9.17-linux-arm64-musl.tar.gz /darkline-arm64.tar.gz
RUN tar -xzf "/darkline-${TARGETARCH}.tar.gz" -C /usr/local/bin darkline && /usr/local/bin/darkline --version

FROM base AS document-worker-build
# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev
COPY apps/api/docker/document-worker.c /tmp/document-worker.c
RUN gcc -O2 -Wall -Werror -o /document-worker /tmp/document-worker.c -Wl,-Bstatic -lseccomp -Wl,-Bdynamic

# The non-root runner shares Bun across AOT services and JavaScript workers. The workspace install stays in the builder.
FROM base AS runner
COPY --from=darkline --chmod=0555 /usr/local/bin/darkline /usr/local/bin/darkline
COPY --from=document-worker-build --chown=10002:10002 /document-worker /usr/local/bin/document-worker
RUN chmod 6555 /usr/local/bin/document-worker
# Stamp the running container with the release version so the API can
# return it from /health and tag PostHog events with build metadata.
# Defaults to "dev" for local `docker build` outside the release flow.
ARG STELLA_VERSION=dev
ARG STELLA_COMMIT_SHA=dev
ARG RAILWAY_GIT_COMMIT_SHA=dev
ENV STELLA_VERSION=${STELLA_VERSION}
ENV STELLA_COMMIT_SHA=${STELLA_COMMIT_SHA}
ENV RAILWAY_GIT_COMMIT_SHA=${RAILWAY_GIT_COMMIT_SHA}
ENV NODE_ENV=production
ENV REQUIRE_PERSONAL_AI_KEY=true
ENV STELLA_WORKER_DIR=/app/runtime/workers
ENV DOCUMENT_OCR_MODEL_DIR=/app/ocr-models
ENV TEMPLATE_PACKS_CONTENT_DIR=/app/template-packs-content
RUN groupadd --system --gid 1001 stella && \
    useradd --system --uid 1001 --gid stella --no-create-home stella
COPY --chown=0:0 --from=builder /app/bundles/ /app/
# The collab task definition runs ["/app/collab"]: a launcher for the bundle.
COPY --chown=0:0 --from=install-inputs /app/apps/api/docker/collab /app/collab
# The snippet report reads its query set from a file passed with `--queries`.
COPY --chown=stella:stella --from=builder /app/apps/api/src/scripts/corpus-snippet-compare.sample.json /app/corpus-snippet-compare.sample.json
COPY --chown=stella:stella --from=builder /app/apps/legal-atlas-runner/dist/index.js /app/legal-atlas.js
COPY --chown=stella:stella --from=builder /app/apps/legal-atlas-runner/dist/index.js.map /app/legal-atlas.js.map
COPY --chown=stella:stella --from=builder /app/apps/legal-atlas-runner/dist/eu-ecj-refetch.js /app/eu-ecj-refetch.js
COPY --chown=stella:stella --from=builder /app/apps/legal-atlas-runner/dist/eu-ecj-refetch.js.map /app/eu-ecj-refetch.js.map
# The bundled entrypoint reads migration SQL from this external folder.
COPY --chown=stella:stella --from=builder /app/apps/api/drizzle /app/apps/api/drizzle
# ONNX Runtime is the one native exception: its binding dynamically links a
# sibling shared library, so Bun cannot embed it as one standalone asset. The
# bundled worker resolves this package-owned directory as `../bin`; the image
# smoke executes a real model so a broken native closure fails the build.
COPY --chown=stella:stella --from=builder /app/runtime-onnx/bin /app/runtime/bin
COPY --chown=stella:stella --from=ocr-models / /app/ocr-models
# Bundled template packs: the manifest is compiled into the binary, the DOCX
# bytes are read from TEMPLATE_PACKS_CONTENT_DIR when a pack is installed.
# Copied from the unpruned context stage, which fetches the pinned content when
# the context has no submodule. Incomplete content fails the runtime-asset
# smoke below.
COPY --chown=stella:stella --from=install-inputs \
    /app/packages/template-packs/content/ \
    /app/template-packs-content/
WORKDIR /app/apps/api

USER stella
EXPOSE 3001 3002
# Keep Bun's command handling for both the server and task overrides.
ENTRYPOINT ["/bin/sh", "-c", "ulimit -c 0 && exec /usr/local/bin/docker-entrypoint.sh \"$@\"", "--"]
CMD ["bun", "--aot-program-file", "/app/server.aot"]

# Throwaway verification stage: run the runtime-asset probe on the exact
# runner filesystem, so a missing or unloadable hand-copied asset fails the
# image build instead of the first request that reaches it. The final stage
# below re-selects the runner and forces this stage into the build by copying
# its marker.
FROM builder AS runtime-asset-fixtures
# hadolint ignore=DL3003
RUN cd apps/api && bun src/tests/fixtures/write-image-smoke-zfo.ts /tmp/image-smoke.zfo

FROM runner AS runtime-asset-smoke
RUN /usr/local/bin/document-worker --no-env-file -e 'if (process.geteuid() !== 10002 || process.getegid() !== 10002) process.exit(1)'
RUN setpriv --no-new-privs /usr/local/bin/document-worker --no-env-file -e 'if (process.geteuid() !== 1001 || process.getegid() !== 1001) process.exit(1)'
COPY --from=runtime-asset-fixtures /tmp/image-smoke.zfo /tmp/image-smoke.zfo
COPY --from=builder /app/apps/api/src/lib/search/__fixtures__/schedule.xlsx /tmp/image-smoke.xlsx
RUN bun --no-env-file /app/image-smoke.js && touch /tmp/image-smoke-ok

FROM runner
COPY --chown=stella:stella --from=runtime-asset-smoke /tmp/image-smoke-ok /tmp/image-smoke-ok
