# Pin to digest for supply-chain integrity (oven/bun:1.5.0-slim).
# Run the JavaScript toolchain on the native build host. Cross-platform
# installs select the target's optional native packages explicitly; the final
# image alone belongs to the deployment target.
ARG PREVIOUS_WEB_IMAGE=runtime-base

FROM --platform=$BUILDPLATFORM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS build-base
WORKDIR /app

# hadolint ignore=DL3065
FROM --platform=$TARGETPLATFORM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS runtime-base
WORKDIR /app

# Standalone image builds may carry assets from one immutable previous image.
# Omission reuses the pinned runtime base, which contains no previous assets.
# hadolint ignore=DL3065
FROM --platform=$TARGETPLATFORM ${PREVIOUS_WEB_IMAGE} AS previous-web-image
ARG PREVIOUS_WEB_IMAGE
# hadolint ignore=DL3002
USER root
COPY --chmod=0755 scripts/merge-web-assets.sh /usr/local/bin/merge-web-assets
COPY --chmod=0755 scripts/validate-previous-web-image.sh /usr/local/bin/validate-previous-web-image
RUN if [ "$PREVIOUS_WEB_IMAGE" != runtime-base ]; then \
      /usr/local/bin/validate-previous-web-image "$PREVIOUS_WEB_IMAGE"; \
    fi && \
    mkdir -p /previous-web-assets && : > /previous-web-assets.manifest && \
    if [ -f /app/apps/web/dist/.stella-client-assets ]; then \
      /usr/local/bin/merge-web-assets \
        /app/apps/web/dist/client \
        /app/apps/web/dist/.stella-client-assets \
        /previous-web-assets \
        /previous-web-assets.manifest; \
    fi

FROM build-base AS install-inputs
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

FROM build-base AS pruner
COPY package.json .
RUN bun install -g "turbo@$(bun -p 'require("./package.json").devDependencies.turbo')"
COPY . .
# The prune graph must contain every workspace package that bun.lock resolves
# npm dependencies to: @stll/folio-core (npm) depends on @stll/docx-core,
# @stll/docx-utils, and @stll/template-conditions. The lockfile links the latter
# two to their workspace copies; apps/web declares all three explicitly so the
# pruned context carries the required sources and package manifests even if the
# transitive workspace graph (@stll/web -> @stll/api -> ...) changes.
RUN turbo prune @stll/web --docker

FROM build-base AS deps
COPY --from=install-inputs /json/ .
# The workspace installs keep their download cache inside their own step and
# drop it there, so no layer carries it (Railway rejects cache mounts without
# a service-specific id, which a template cannot know). Materialize the
# isolated store in /app so node_modules never points into the dropped cache.
RUN BUN_INSTALL_CACHE_DIR=/tmp/bun-install-cache \
    BUN_INSTALL_GLOBAL_STORE=0 bun install --filter @stll/web --frozen-lockfile --ignore-scripts --network-concurrency=8 && \
    rm -rf /tmp/bun-install-cache

# Runtime install: the SSR server bundle (dist/server/server.js) externalises
# its imports, so they must resolve from `dependencies` alone with
# devDependencies stripped. Select target-native optional packages while Bun
# itself stays on the native build platform; running Bun through QEMU is not a
# reliable image-build boundary.
FROM build-base AS deps-prod
ARG TARGETARCH
COPY --from=install-inputs /json/ .
RUN case "${TARGETARCH}" in \
      amd64) target_cpu=x64 ;; \
      arm64) target_cpu=arm64 ;; \
      *) echo "unsupported web runtime architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac && \
    BUN_INSTALL_CACHE_DIR=/tmp/bun-install-cache BUN_INSTALL_GLOBAL_STORE=0 bun install --filter @stll/web --production --frozen-lockfile --ignore-scripts \
      --network-concurrency=8 --cpu="${target_cpu}" --os=linux && \
    rm -rf /tmp/bun-install-cache

FROM deps AS web-build
ARG STELLA_VERSION=dev
ARG STELLA_COMMIT_SHA=dev
ARG RAILWAY_GIT_COMMIT_SHA=dev
ARG PUBLIC_API_URL
ARG PUBLIC_BROWSER_API_URL
ARG PUBLIC_APP_URL
ARG PUBLIC_GOOGLE_LOGIN_ENABLED
ARG PUBLIC_MICROSOFT_LOGIN_ENABLED
ARG PUBLIC_APPLE_LOGIN_ENABLED
# hadolint ignore=DL3064
ARG PUBLIC_POSTHOG_TOKEN
ARG PUBLIC_POSTHOG_HOST
ARG PUBLIC_POSTHOG_UI_HOST
ARG PUBLIC_LAW_ENABLED
ARG PUBLIC_LAW_INDEXING_ENABLED
ARG SEO_INDEXABLE=false
ARG PUBLIC_TOOLS_ENABLED
ARG PUBLIC_TOOLS_INDEXING_ENABLED
ARG PUBLIC_KNOWLEDGE_ENABLED
ARG PUBLIC_KNOWLEDGE_INDEXING_ENABLED
ARG S3_BUCKET
ARG S3_ENDPOINT
ARG VITE_COLLAB_URL
ARG VITE_DESKTOP_BRIDGE_PORT
ARG VITE_DESKTOP_RELEASES_BASE_URL
ARG VITE_FEATURE_FOLIO_COLLAB
ARG VITE_FEATURE_USAGE
ARG VITE_POSTHOG_LOCAL_DEBUG
ARG VITE_BETA_FEATURES_ENABLED=true
ARG VITE_FEATURE_GOVERNED_WORKFLOW=false
ARG VITE_FEATURE_INBOX=false
ARG VITE_FEATURE_PDF_AREA_REDACTION=false
ARG VITE_SELFHOST=true
ARG VITE_TERMS_URL
ARG VITE_WORKFLOWS_ENABLED
ENV NODE_ENV=production
ENV STELLA_VERSION=${STELLA_VERSION}
ENV STELLA_COMMIT_SHA=${STELLA_COMMIT_SHA}
ENV RAILWAY_GIT_COMMIT_SHA=${RAILWAY_GIT_COMMIT_SHA}
COPY --from=pruner /app/out/full/ .
COPY --from=pruner /app/VERSION ./VERSION
RUN test -n "${PUBLIC_API_URL}" || (echo "PUBLIC_API_URL build arg is required" >&2; exit 1)
RUN test -n "${PUBLIC_APP_URL}" || (echo "PUBLIC_APP_URL build arg is required" >&2; exit 1)
RUN VITE_API_URL="${PUBLIC_API_URL}" \
    VITE_BROWSER_API_URL="${PUBLIC_BROWSER_API_URL}" \
    VITE_PUBLIC_APP_URL="${PUBLIC_APP_URL}" \
    VITE_AUTH_GOOGLE="${PUBLIC_GOOGLE_LOGIN_ENABLED}" \
    VITE_AUTH_MICROSOFT="${PUBLIC_MICROSOFT_LOGIN_ENABLED}" \
    VITE_AUTH_APPLE="${PUBLIC_APPLE_LOGIN_ENABLED}" \
    VITE_POSTHOG_KEY="${PUBLIC_POSTHOG_TOKEN}" \
    VITE_POSTHOG_HOST="${PUBLIC_POSTHOG_HOST}" \
    VITE_POSTHOG_UI_HOST="${PUBLIC_POSTHOG_UI_HOST}" \
    VITE_PUBLIC_LAW_ENABLED="${PUBLIC_LAW_ENABLED}" \
    VITE_PUBLIC_LAW_INDEXING_ENABLED="${PUBLIC_LAW_INDEXING_ENABLED}" \
    VITE_SEO_INDEXABLE="${SEO_INDEXABLE}" \
    VITE_PUBLIC_TOOLS_ENABLED="${PUBLIC_TOOLS_ENABLED}" \
    VITE_PUBLIC_TOOLS_INDEXING_ENABLED="${PUBLIC_TOOLS_INDEXING_ENABLED}" \
    VITE_PUBLIC_KNOWLEDGE_ENABLED="${PUBLIC_KNOWLEDGE_ENABLED}" \
    VITE_PUBLIC_KNOWLEDGE_INDEXING_ENABLED="${PUBLIC_KNOWLEDGE_INDEXING_ENABLED}" \
    VITE_COLLAB_URL="${VITE_COLLAB_URL}" \
    VITE_DESKTOP_BRIDGE_PORT="${VITE_DESKTOP_BRIDGE_PORT}" \
    VITE_DESKTOP_RELEASES_BASE_URL="${VITE_DESKTOP_RELEASES_BASE_URL}" \
    VITE_DOCUMENTS_BUCKET="${S3_BUCKET}" \
    VITE_DOCUMENTS_ENDPOINT="${S3_ENDPOINT}" \
    VITE_FEATURE_FOLIO_COLLAB="${VITE_FEATURE_FOLIO_COLLAB}" \
    VITE_FEATURE_USAGE="${VITE_FEATURE_USAGE}" \
    VITE_POSTHOG_LOCAL_DEBUG="${VITE_POSTHOG_LOCAL_DEBUG}" \
    VITE_BETA_FEATURES_ENABLED="${VITE_BETA_FEATURES_ENABLED}" \
    VITE_FEATURE_GOVERNED_WORKFLOW="${VITE_FEATURE_GOVERNED_WORKFLOW}" \
    VITE_FEATURE_INBOX="${VITE_FEATURE_INBOX}" \
    VITE_FEATURE_PDF_AREA_REDACTION="${VITE_FEATURE_PDF_AREA_REDACTION}" \
    VITE_SELFHOST="${VITE_SELFHOST}" \
    VITE_TERMS_URL="${VITE_TERMS_URL}" \
    VITE_WORKFLOWS_ENABLED="${VITE_WORKFLOWS_ENABLED}" \
    bun --filter @stll/web build

# No build step ever holds the error tracker's upload key. Official builds run
# this stage's publish script in a container that does (build-web-image), and
# pass the injected chunks back as web-client-published below; every build
# drops the maps here so none reaches the runtime image.
FROM web-build AS builder
RUN bun apps/web/scripts/publish-sourcemaps.ts
# Record only this build's output before any previous-release files are added.
RUN find apps/web/dist/client -type f -printf '%P\n' \
      > apps/web/dist/.stella-client-assets && \
    LC_ALL=C sort -o apps/web/dist/.stella-client-assets \
      apps/web/dist/.stella-client-assets
# Stage the workspace packages reached by externalized runtime dependencies
# (closure derived from bun.lock) in their published dist shape. The runner
# overlays this tree so it never resolves TypeScript source. Restore the
# committed root manifest first: the out/full copy above overwrote it with
# Turbo's pruned root package.json (an explicit workspace subset), and the
# staging install resolving that subset against the committed lockfile fails
# --frozen-lockfile. bun.lock is restored defensively alongside it: today
# out/full carries no lockfile (Turbo emits its pruned one at out/bun.lock,
# which no stage copies), so the committed one from the deps stage survives,
# but this install must never depend on that staying true.
COPY --from=install-inputs /json/bun.lock /json/package.json ./
COPY --from=pruner /app/scripts/publish-manifest.ts /app/scripts/stage-web-runtime.ts /app/scripts/web-runtime-closure.ts ./scripts/
RUN BUN_INSTALL_CACHE_DIR=/tmp/bun-install-cache BUN_INSTALL_GLOBAL_STORE=0 \
    bun scripts/stage-web-runtime.ts /app/web-runtime-stage --install-build-deps && \
    rm -rf /tmp/bun-install-cache

# The published client chunks, injected with the ids the error tracker matches
# at capture time and stripped of their maps. Official builds pass them as a
# build context; every other build overlays nothing.
# hadolint ignore=DL3065
FROM --platform=$TARGETPLATFORM scratch AS web-client-published

# Assemble the final dist tree (built output + published client overlay +
# previous-release gap fill) in a throwaway stage so the runtime image receives
# apps/web/dist in a single layer instead of keeping earlier overwritten and
# deleted copies in lower OCI layers.
FROM runtime-base AS web-dist-assemble
COPY --from=builder /app/apps/web/dist /assembled-dist
# A published client must hold exactly this build's file names (content-hashed
# chunks), or it came from another build and the server would reference files
# it does not carry.
COPY --from=web-client-published / /tmp/web-client-published/
# hadolint ignore=DL3003
RUN published=/tmp/web-client-published client=/assembled-dist/client && \
    first_file="$(find "$published" -type f -print -quit)" && \
    if [ -n "$first_file" ]; then \
      first_map="$(find "$published" -name '*.map' -print -quit)" && \
      if [ -n "$first_map" ]; then \
        echo "published web client still carries source maps" >&2; exit 1; \
      fi && \
      (cd "$published" && find . -type f) > /tmp/web-client-published.files && \
      (cd "$client" && find . -type f) > /tmp/web-client-built.files && \
      LC_ALL=C sort -o /tmp/web-client-published.files /tmp/web-client-published.files && \
      LC_ALL=C sort -o /tmp/web-client-built.files /tmp/web-client-built.files && \
      if ! cmp -s /tmp/web-client-published.files /tmp/web-client-built.files; then \
        echo "published web client files differ from this build's" >&2; exit 1; \
      fi && \
      cp -a "$published/." "$client/"; \
    fi
COPY --chmod=0755 scripts/merge-web-assets.sh /usr/local/bin/merge-web-assets
COPY --from=previous-web-image /previous-web-assets /tmp/previous-web-assets
COPY --from=previous-web-image /previous-web-assets.manifest /tmp/previous-web-assets.manifest
RUN /usr/local/bin/merge-web-assets \
      /tmp/previous-web-assets \
      /tmp/previous-web-assets.manifest \
      /assembled-dist/client

FROM runtime-base AS runner
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3002
RUN groupadd --system --gid 1001 stella && \
    useradd --system --uid 1001 --gid stella --no-create-home stella
COPY --from=deps-prod /app/ .
# Bun links workspace dependencies into /app/packages. Folio remains external
# to the SSR bundle and imports those workspaces at runtime; overlay the
# staged dist-shaped closure (derived from bun.lock at build time) onto the
# manifest tree so the runner never ships or resolves TypeScript source.
COPY --chown=stella:stella --from=pruner /app/out/json/ .
COPY --chown=stella:stella --from=builder /app/web-runtime-stage/ .
COPY --chown=stella:stella --from=web-dist-assemble /assembled-dist ./apps/web/dist
WORKDIR /app/apps/web
USER stella
EXPOSE 3002
CMD ["bun", "dist/runtime.js"]
