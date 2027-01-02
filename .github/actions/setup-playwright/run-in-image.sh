#!/usr/bin/env bash
set -euo pipefail

# Clear registry credentials even if validation, resolution, or pulling fails.
trap 'docker logout ghcr.io' EXIT
workspace=${GITHUB_WORKSPACE:?GITHUB_WORKSPACE is required}
image=$(cat "$workspace/.github/actions/setup-playwright/image.txt")
if [[ ! "$image" =~ ^mcr\.microsoft\.com/playwright:v[0-9]+\.[0-9]+\.[0-9]+-noble@sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::Playwright image must be pinned by version and digest" >&2
  exit 1
fi
if [[ -n "${CI_PLAYWRIGHT_IMAGE:-}" ]]; then
  if [[ "$CI_PLAYWRIGHT_IMAGE" != "$image" && "$CI_PLAYWRIGHT_IMAGE" != "ghcr.io/stella/ci-mirror/playwright:${image#*:}" ]]; then
    echo "::error::Cached browser image does not match the pinned image" >&2
    exit 1
  fi
  image=$CI_PLAYWRIGHT_IMAGE
elif [[ "${CI_IMAGE_MIRROR_ENABLED:-false}" == true ]]; then
  image=$(bun "$workspace/scripts/ci-service-images.ts" --image "$image")
fi
image=$(bun "$workspace/scripts/ci-service-images.ts" --pull-large-image "$image")
docker logout ghcr.io
trap - EXIT
# Later browser steps reuse the resolved image after authentication is removed.
if [[ -n "${GITHUB_ENV:-}" ]]; then
  echo "CI_PLAYWRIGHT_IMAGE=$image" >>"$GITHUB_ENV"
fi
if [[ "${1:-}" == --prepare ]]; then
  exit 0
fi
network=host
if [[ "${1:-}" == --offline ]]; then
  network=none
  shift
fi
if [[ "$#" -eq 0 ]]; then
  echo "::error::A browser command is required" >&2
  exit 1
fi
# Safe Chain may put a shell shim on PATH; mount Bun's native executable.
bun_binary=$(bun -p 'process.execPath')
# Isolated global-store entries link outside the workspace into this cache.
bun_cache=$(bun pm cache)
if [[ "$bun_cache" != /* || ! -d "$bun_cache" ]]; then
  echo "::error::Bun install cache is missing or is not an absolute path" >&2
  exit 1
fi
if [[ "$network" == none ]]; then
  echo "Bun install cache: $bun_cache"
  readlink "$workspace/${PLAYWRIGHT_PACKAGE_DIR:-apps/web}/node_modules/@playwright/test" || true
  realpath "$workspace/${PLAYWRIGHT_PACKAGE_DIR:-apps/web}/node_modules/@playwright/test"
fi
args=(run --pull=never --rm --init --ipc=host --network "$network"
  --user "$(id -u):$(id -g)"
  --volume "$workspace:$workspace"
  --volume "$bun_cache:$bun_cache:ro"
  --env "BUN_INSTALL_CACHE_DIR=$bun_cache"
  --volume "$bun_binary:/usr/local/bin/bun:ro"
  --volume "$bun_binary:/usr/local/bin/bunx:ro"
  --workdir "$PWD"
  --env HOME=/tmp/playwright-home
  --env PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
  --env PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1)
if [[ -n "${FLAKY_TEST_QUARANTINE_REPORT_DIR:-}" ]]; then
  if [[ "$FLAKY_TEST_QUARANTINE_REPORT_DIR" != /* ]]; then
    echo "::error::Flaky-test quarantine report directory must be an absolute path" >&2
    exit 1
  fi
  mkdir -p "$FLAKY_TEST_QUARANTINE_REPORT_DIR"
  args+=(--volume "$FLAKY_TEST_QUARANTINE_REPORT_DIR:$FLAKY_TEST_QUARANTINE_REPORT_DIR:rw")
fi
# Forward browser inputs only, never runner tokens or the Docker socket.
for key in BUN_OPTIONS FLAKY_TEST_QUARANTINE_REPORT_DIR PLAYWRIGHT_PACKAGE_DIR BROWSERS CI NODE_ENV E2E_EXECUTION_PROFILE E2E_ROUTE_SMOKE_GROUPS E2E_EXPECT_DEV_ROUTES E2E_OUTPUT_DIR \
  E2E_WEB_URL E2E_API_URL E2E_LANDING_URL E2E_NETWORK_BASELINE \
  E2E_SOAK_SEED E2E_SOAK_STEPS E2E_SOAK_REPLAY \
  E2E_EDGE_HEADER_NAME E2E_EDGE_HEADER_VALUE SMOKE_SESSION_SECRET \
  JOURNEY_SIGN_IN JOURNEY_SMOKE_SESSION_URL APP_REVIEW_ACCOUNT_EMAIL REVIEW_ACCOUNT_PASSWORD \
  STAGING_STATE EXPECTED_COMMIT PLAYWRIGHT_BLOB_OUTPUT_NAME PLAYWRIGHT_JSON_OUTPUT_FILE PWTEST_SHARD_WEIGHTS \
  MARKETING_CAPTURE MARKETING_COMMIT MARKETING_THEME GITHUB_EVENT_NAME GITHUB_SHA GITHUB_WORKSPACE; do
  if printenv "$key" >/dev/null; then
    args+=(--env "$key")
  fi
done
if [[ -n "${GITHUB_STEP_SUMMARY:-}" && -f "$GITHUB_STEP_SUMMARY" ]]; then
  args+=(--env GITHUB_STEP_SUMMARY --volume "$GITHUB_STEP_SUMMARY:$GITHUB_STEP_SUMMARY")
fi
exec docker "${args[@]}" "$image" bash -euc 'mkdir -p "$HOME"; exec "$@"' -- "$@"
