#!/usr/bin/env bash
set -euo pipefail
bun .workflow-tooling/scripts/ci-service-images.ts --pull-inventory postgres redis >> "$GITHUB_ENV"
