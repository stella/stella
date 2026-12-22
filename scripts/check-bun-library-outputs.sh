#!/usr/bin/env bash
set -euo pipefail

for package in business-registries country-codes conditions docx-utils template-conditions; do
  bun scripts/check-published-exports.ts "packages/$package"
done

# These packages retain source conditions in their own manifests.
for package in boe infosoud locales; do
  bun run --cwd "packages/$package" build
  test -s "packages/$package/dist/index.d.ts"
  bun -e "await import('./packages/$package/dist/index.js')"
done
bun packages/infosoud/dist/cli.js --help
