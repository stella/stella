#!/usr/bin/env bash
set -euo pipefail

# Presence of this source-side script marks tags supporting store packages.
: "${VERSION:?Release version required}"
: "${RUNNER_TEMP:?Runner temporary directory required}"

bash scripts/retry.sh bun ci --filter @stll/extension --ignore-scripts
bun --filter @stll/extension zip
# Check the packaged manifest and bundles, rather than only the build directory.
unpack_dir="$(mktemp -d "${RUNNER_TEMP%/}/extension-package.XXXXXX")"
trap 'rm -rf "$unpack_dir"' EXIT
unzip -q "apps/extension/.output/stella-extension-chrome-${VERSION}.zip" -d "$unpack_dir"
bun apps/extension/scripts/assert-manifest.ts production "$VERSION" "$unpack_dir/manifest.json"
