#!/usr/bin/env bash
# Runs the desktop tests that need a real Windows: the clipboard against a
# second process that copies (nothing else on the runner uses it), and the job
# that ends a process with everything it started.
set -euo pipefail
target="$1"
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml \
  -p stella-desktop-macos --lib --target "$target" --frozen \
  -- clipboard_turn process_job
