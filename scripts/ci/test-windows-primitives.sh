#!/usr/bin/env bash
# Runs the desktop tests that need a real Windows: the clipboard against a
# second process that copies (nothing else on the runner uses it), and the job
# that ends a process with everything it started.
set -euo pipefail
target="$1"
filters=(clipboard_turn process_job windows_pasteboard)
for filter in "${filters[@]}"; do
  listed="$(cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml \
    -p stella-desktop-macos --lib --target "$target" --frozen \
    -- --list "$filter")"
  if ! grep -q ': test$' <<< "$listed"; then
    printf 'Expected at least one test matching filter: %s\n' "$filter" >&2
    exit 1
  fi
done
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml \
  -p stella-desktop-macos --lib --target "$target" --frozen \
  -- "${filters[@]}"
