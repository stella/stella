#!/usr/bin/env bash
# Run after prepare-wasm-rust.sh. Keep path dependencies outside the lint scope.
set -euo pipefail

locks=$(bun scripts/ci/wasm-locks.ts)
[[ -n $locks ]]
# Report findings for every crate in one pass. Each failure still fails CI.
status=0
while IFS= read -r lock; do
  (
    cd "${lock%/*}" || exit 1
    crate_status=0
    cargo fmt --check || crate_status=1
    # The PDF bindings patch out native networking dependencies. Their
    # supported compilation target is wasm32 only.
    if [[ $lock != packages/pdf-engine/* ]]; then
      cargo clippy --frozen --all-targets -- -D warnings || crate_status=1
    fi
    # The host pass cannot see cfg(target_arch = "wasm32") bindings.
    cargo clippy --frozen --target wasm32-unknown-unknown --lib -- -D warnings || crate_status=1
    exit "$crate_status"
  ) || status=1
done <<<"$locks"
exit "$status"
