#!/usr/bin/env bash
# Runs the one desktop test that needs a real Windows clipboard, against a
# second process that copies. Nothing else on the runner uses the clipboard.
set -euo pipefail
target="$1"
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml \
  -p stella-desktop-macos --lib --target "$target" --frozen \
  -- clipboard_turn
