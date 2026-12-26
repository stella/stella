#!/usr/bin/env bash
# Run after prepare-wasm-rust.sh. Keep path dependencies outside the lint scope.
set -euo pipefail

locks=$(git ls-files 'packages/*/Cargo.lock')
[[ -n $locks ]]
while IFS= read -r lock; do
  (
    cd "${lock%/*}"
    cargo fmt --check
    # The PDF bindings patch out native networking dependencies. Their
    # supported compilation target is wasm32 only.
    if [[ $lock != packages/pdf-engine/* ]]; then
      cargo clippy --frozen --all-targets -- -D warnings
    fi
    # The host pass cannot see cfg(target_arch = "wasm32") bindings.
    cargo clippy --frozen --target wasm32-unknown-unknown --lib -- -D warnings
  )
done <<<"$locks"
