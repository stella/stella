#!/usr/bin/env bash
set -euo pipefail

exec bash "$(dirname "${BASH_SOURCE[0]}")/../../../scripts/build-wasm-container.sh" recording-wasm "$@"
