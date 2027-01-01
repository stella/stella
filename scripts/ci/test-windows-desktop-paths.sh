#!/usr/bin/env bash
# Runs the desktop app's tests of files and folders on a real Windows: drive
# letters, `\` between the parts, names without case, files held by others.
# It takes whole modules, so a new test in one of them runs here too. The
# arguments are those of the step that builds every test program, so nothing
# is built twice.
set -euo pipefail
target="$1"
desktop_tests() {
  cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml \
    --workspace --lib --features allocation-tests --target "$target" --frozen \
    "$@"
}
modules=(
  app_data
  desktop_runner::read_limits
  desktop_runner::run_folders
  device_preference
  document_sessions
  harness_archive
  harness_release
  harness_sidecar::retired_dir_tests
  local_linked_folders
  local_skill_folders
  local_store
  logging
  marker_file
  session_manager
  session_store
  transcribe_save
  unanswered_upload
)
listed="$(desktop_tests -- --list)"
for module in "${modules[@]}"; do
  if ! grep -q "^$module::.*: test\$" <<<"$listed"; then
    printf 'Expected at least one test in module: %s\n' "$module" >&2
    exit 1
  fi
done
desktop_tests -- "${modules[@]/%/::}"
