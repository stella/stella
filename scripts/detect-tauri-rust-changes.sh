#!/usr/bin/env bash
#
# Detect whether a changed-path list should run desktop Rust checks.
# Keep this as the single source of truth for Tauri Rust CI path rules.
set -euo pipefail

desktop_rust_checks_required=false

for file in "$@"; do
  case "$file" in
    apps/desktop/rust-toolchain.toml|apps/desktop/src-tauri/*|apps/desktop/fixtures/*|apps/desktop/docs/activity-data-map.gen.md|apps/desktop/src/i18n/langs/*|apps/desktop/src/activity/preview-apps.json|apps/desktop/src/activity/password-managers.json|apps/desktop/src/activity/detail-scrub.json|apps/desktop/src/clipboard/clipboard-types.ts|apps/desktop/src/mainview/settings-pages.ts|packages/api-contract/src/desktop-account-link.fixtures.json|packages/api-contract/src/desktop-account-policy.json|packages/api-contract/src/desktop-dictation-cleanup.fixture.json|packages/api-contract/src/desktop-dictation-cleanup.json|packages/api-contract/src/desktop-dictation-cleanup.plausibility.json|packages/api-contract/src/desktop-dictation-transcription.json|packages/api-contract/src/dictation-learned-fixes.json|packages/api-contract/src/dictation-custom-words.json|packages/transcript/src/spelling.fixtures.json|packages/transcript/src/corrections.fixtures.json|packages/transcript/src/citations.rules.json|packages/transcript/src/citations.fixtures.json|packages/transcript/src/join.fixtures.json|packages/api-contract/src/desktop-feature-access.json|packages/api-contract/src/desktop-handoff.ts|packages/api-contract/src/desktop-presence-policy.json|packages/api-contract/src/desktop-presence-request.fixture.json|packages/api-contract/src/desktop-presence-answer.fixture.json|packages/api-contract/src/desktop-update-feed.json|packages/api-contract/src/desktop-runner.fixtures.json|packages/agent-engine/src/sidecar/protocol.fixtures.json|packages/api-contract/src/desktop-edit-file-types.ts|packages/api-contract/src/desktop-registry.ts|packages/api-contract/src/desktop-rpc.gen.ts|packages/api-contract/src/chat-local-run-step-content.fixtures.json|packages/ui/generated/outcome-page.*.gen.html)
      desktop_rust_checks_required=true
      break
      ;;
  esac
done

echo "$desktop_rust_checks_required"
