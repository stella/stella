#!/usr/bin/env bash
#
# Decide whether the desktop (Tauri) release pipeline needs to build
# and publish installers for a given release tag, or whether it can
# safely carry the previous release forward untouched.
#
# WHY this exists
# ---------------
# Building + signing + notarizing the desktop app is expensive (tens
# of minutes across Windows + macOS) and, more importantly, every
# publish forces a ~30 MB redownload + restart on end users via the
# updater. A release that changed nothing desktop-relevant (a
# backend-only version bump, say) should NOT churn that update. This
# script centralises the "did anything the desktop actually ships
# change?" decision so both the workflow and its test exercise the
# exact same logic.
#
# The desktop app bundles its own window UI with the workspace code
# that UI imports, and the harness sidecar compiled from
# packages/agent-engine. It does NOT embed apps/web or the
# @stll/folio-* editor packages: desktop<->web compatibility is guaranteed by the
# bridge protocol version handshake (BRIDGE_VERSION in
# apps/desktop/src-tauri/src/types.rs vs MIN_DESKTOP_BRIDGE_VERSION
# in apps/web/src/lib/desktop-bridge.ts), not by version lockstep. So
# the desktop may lawfully skip releases; its version simply has gaps.
#
# Channel-EXACT comparison
# ------------------------
# We compare the current tag only against the most recent PRIOR tag on
# the SAME channel (prod/rc/beta/alpha, via scripts/release-channel.sh)
# that actually has a published desktop manifest. This differs from the
# older inline logic, which compared any prerelease against any other
# prerelease channel. That was not transitive: when rc and beta tags
# interleave, an rc release could diff against an intervening beta and
# leave the previous rc user's manifest permanently stale. Comparing
# same-channel-to-same-channel fixes that, and it is also what makes
# the stable (prod) channel skippable at all (the old code always
# rebuilt stable).
#
# Transitivity / why "has latest.json" is the right marker
# --------------------------------------------------------
# A release that SKIPS still ends up with the previous release's
# latest.json: the workflow's carry-forward job copies the prior
# stable release's desktop assets (installers + latest.json) onto the
# skipped release before flipping it to `--latest`. So "has a
# latest.json asset" marks EVERY release a desktop client would have
# received on that channel, whether freshly built or carried forward.
# Diffing against the most recent such same-channel tag is therefore
# sound: each skipped link in the chain was itself verified diff-empty
# against its own predecessor, so an empty diff against the latest
# shipped-or-carried tag implies no desktop change since the last
# build the user actually installed.
#
# Interface
# ---------
#   bash scripts/detect-desktop-release-changes.sh <current-tag>
# Requires:
#   - GH_TOKEN in the environment (used by `gh release view`).
#   - Run inside the repo checkout with full history AND tags fetched
#     (git diff + git tag both need them).
# Prints GitHub-Actions-output style lines on stdout (so the caller
# can `>> "$GITHUB_OUTPUT"`); all human-readable logging goes to
# stderr:
#   should_build=true|false
#   previous_tag=<tag>     (empty when no comparable predecessor found)
set -euo pipefail

gh_retry_script="${GH_RETRY_SCRIPT:-$(dirname "${BASH_SOURCE[0]}")/gh-retry.sh}"

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <current-tag>" >&2
  exit 1
fi

if [[ -z "${GH_TOKEN:-}" ]]; then
  echo "::error::GH_TOKEN must be set (used by 'gh release view')" >&2
  exit 1
fi

current_tag="$1"

# Resolve the sibling channel script relative to this file so the
# workflow, the test harness (which runs from a fixture repo cwd),
# and a direct invocation all find the same implementation.
script_dir="$(cd "$(dirname "$0")" && pwd)"
release_channel="$script_dir/release-channel.sh"

current_channel="$(bash "$release_channel" "$current_tag")"
echo "Current tag $current_tag is on channel '$current_channel'" >&2

# Paths whose changes justify a fresh desktop build. Each is here
# because it ends up inside the shipped binary or drives the release
# pipeline that produces it:
#   - apps/desktop/                          the app itself
#   - the packages/ entries                  workspace code bundled by the
#                                            windows or the harness sidecar,
#                                            or compiled into the native app:
#                                            a whole package where the desktop
#                                            uses much of it or it is small,
#                                            single files otherwise. The tests
#                                            release-inputs.test.ts (windows)
#                                            and build-sidecar.test.ts
#                                            (sidecar) bundle both and name
#                                            every file missing here
#   - scripts/rename-desktop-artifacts.sh    stable artifact naming
#   - scripts/build-updater-manifest.sh      latest.json generation
#   - scripts/release-channel.sh             channel routing
#   - scripts/detect-desktop-release-changes.sh  this decision itself
#   - .github/workflows/release-desktop.yml  the pipeline definition
# Deliberately NOT included:
#   - apps/web/ and the @stll/folio-* editor packages: not bundled by
#     the desktop app (the old "the Tauri build embeds the web bundle"
#     comment was stale and wrong; compatibility is the bridge handshake).
#   - VERSION: every tag exists because VERSION bumped, so including
#     it would make the diff never empty and defeat the skip entirely.
#   - Root package.json / bun.lock: these change with nearly every
#     release (repo-wide dependency maintenance), so including them
#     would also defeat the skip. This is an accepted staleness
#     window: a root catalog or lockfile bump of a settings-webview JS
#     dep, or of an npm package the harness sidecar bundles, does not
#     rebuild the desktop until the next in-path change. The
#     shipped native binary's dependencies are pinned in-tree
#     (apps/desktop/src-tauri/Cargo.lock) and therefore ARE covered;
#     when a root-level bump must ship immediately, a manual
#     workflow_dispatch of release-desktop.yml forces a build.
rebuild_paths=(
  "apps/desktop/"
  "packages/agent-engine/"
  "packages/brand/"
  "packages/browser-page/"
  "packages/collections/"
  "packages/concurrency/"
  "packages/decision-reader/"
  "packages/docx-authoring/"
  "packages/errors/"
  "packages/fetch/"
  "packages/locales/"
  "packages/markdown-editor/"
  "packages/portable-path/"
  "packages/sha256/"
  "packages/text-normalize/"
  "packages/transcript/"
  "packages/ui/"
  "packages/uuid-codec/"
  "packages/agent-input/src/numeric-token.ts"
  "packages/api-contract/src/agent-harness.ts"
  "packages/api-contract/src/ai-disclosure.ts"
  "packages/api-contract/src/ai-errors.ts"
  "packages/api-contract/src/api-date.ts"
  "packages/api-contract/src/api-version.ts"
  "packages/api-contract/src/billing.ts"
  "packages/api-contract/src/browser-control-codes.ts"
  "packages/api-contract/src/browser-control.ts"
  "packages/api-contract/src/browser-downloads.ts"
  "packages/api-contract/src/browser-site-grants.ts"
  "packages/api-contract/src/browser-step-gate.ts"
  "packages/api-contract/src/business-registries.ts"
  "packages/api-contract/src/chat-agent-permission-subject.ts"
  "packages/api-contract/src/chat-standing-permission.ts"
  "packages/api-contract/src/chat-local-run-approval-paths.ts"
  "packages/api-contract/src/chat-local-run-notice.ts"
  "packages/api-contract/src/chat-local-run-question.ts"
  "packages/api-contract/src/chat-local-run-request.ts"
  "packages/api-contract/src/chat-local-run-shown-text.ts"
  "packages/api-contract/src/chat-local-run-step-content.ts"
  "packages/api-contract/src/chat-local-run-step-output.ts"
  "packages/api-contract/src/chat-local-run-steps.ts"
  "packages/api-contract/src/chat-local-run-tool.ts"
  "packages/api-contract/src/chat-run-target-codes.ts"
  "packages/api-contract/src/chat-run-target.ts"
  "packages/api-contract/src/chat-tool-policy.ts"
  "packages/api-contract/src/desktop-account-policy.json"
  "packages/api-contract/src/desktop-billing-drafts-codes.ts"
  "packages/api-contract/src/desktop-billing-drafts.ts"
  "packages/api-contract/src/desktop-dictation-cleanup.json"
  "packages/api-contract/src/desktop-dictation-cleanup.ts"
  "packages/api-contract/src/desktop-dictation-transcription.json"
  "packages/api-contract/src/desktop-edit-file-types.ts"
  "packages/api-contract/src/desktop-feature-access.json"
  "packages/api-contract/src/desktop-presence-policy.json"
  "packages/api-contract/src/desktop-presence.ts"
  "packages/api-contract/src/desktop-registry.ts"
  "packages/api-contract/src/desktop-runner-answers.ts"
  "packages/api-contract/src/desktop-runner-stored.ts"
  "packages/api-contract/src/desktop-runner.ts"
  "packages/api-contract/src/desktop-time-entries-codes.ts"
  "packages/api-contract/src/desktop-time-entries.ts"
  "packages/api-contract/src/dictation-cleanup-model.ts"
  "packages/api-contract/src/dictation-custom-words.json"
  "packages/api-contract/src/dictation-learned-fixes.json"
  "packages/api-contract/src/dictation-vocabulary.ts"
  "packages/api-contract/src/display-name.ts"
  "packages/api-contract/src/document-version-upload.ts"
  "packages/api-contract/src/entity-options.ts"
  "packages/api-contract/src/file-scan-warnings.ts"
  "packages/api-contract/src/legal-reader-annotations.ts"
  "packages/api-contract/src/limits.ts"
  "packages/api-contract/src/local-run-documents.ts"
  "packages/api-contract/src/local-run-network.ts"
  "packages/api-contract/src/mcp-chat-tool-policy.gen.ts"
  "packages/api-contract/src/mcp-tool-names.gen.ts"
  "packages/api-contract/src/mime-types.ts"
  "packages/api-contract/src/pin-sync.ts"
  "packages/api-contract/src/safe-id.ts"
  "packages/api-contract/src/transcription.ts"
  "packages/api-contract/src/user-file-url.ts"
  "packages/api-contract/src/uuid.ts"
  "packages/business-registries/src/ares/court-names.ts"
  "packages/business-registries/src/ares/default-format.ts"
  "packages/business-registries/src/brreg/default-format.ts"
  "packages/business-registries/src/brreg/identifier-format.ts"
  "packages/business-registries/src/companies-house/default-format.ts"
  "packages/business-registries/src/default-formats.ts"
  "packages/business-registries/src/format-clauses.ts"
  "packages/business-registries/src/krs/default-format.ts"
  "packages/business-registries/src/orsr/court-names.ts"
  "packages/business-registries/src/orsr/default-format.ts"
  "packages/business-registries/src/orsr/identifier-format.ts"
  "packages/business-registries/src/prh/default-format.ts"
  "packages/business-registries/src/recherche-entreprises/default-format.ts"
  "packages/business-registries/src/recherche-entreprises/identifier-format.ts"
  "packages/scripts/src/react-compiler-options.ts"
  "packages/skills/src/frontmatter-fence.ts"
  "packages/skills/src/frontmatter.ts"
  "packages/skills/src/network-hosts.ts"
  "scripts/rename-desktop-artifacts.sh"
  "scripts/build-updater-manifest.sh"
  "scripts/release-channel.sh"
  "scripts/detect-desktop-release-changes.sh"
  ".github/workflows/release-desktop.yml"
)

# Find the most recent prior tag on the SAME channel that has a
# published desktop manifest (latest.json). `--merged` restricts the
# candidates to ancestors of the current tag: a retried run that
# executes after a NEWER tag already exists must not pick that tag and
# diff forward against it. bash 3.2 on macOS runners has no `mapfile`,
# so read the listing through a while-read loop; it is taken first, so a
# failed listing stops here instead of reading as "no prior release".
previous_tag=""
tags="$(git tag --sort=-creatordate --merged "$current_tag" --list 'v*')"
while IFS= read -r tag; do
  [[ -z "$tag" || "$tag" == "$current_tag" ]] && continue

  # Skip tags whose shape release-channel.sh rejects (e.g. a malformed
  # or non-release tag) rather than aborting the whole run.
  tag_channel="$(bash "$release_channel" "$tag" 2>/dev/null)" || continue
  [[ "$tag_channel" != "$current_channel" ]] && continue

  # Only consider a tag whose GitHub Release actually carries a
  # latest.json asset: that is the marker of a release a desktop
  # client on this channel would have received (built or carried).
  if asset_names="$(bash "$gh_retry_script" release view "$tag" --json assets --jq '.assets[].name')" &&
    grep -Fqx 'latest.json' <<<"$asset_names"; then
    previous_tag="$tag"
    break
  fi
done <<<"$tags"

if [[ -z "$previous_tag" ]]; then
  echo "No prior '$current_channel' release with a desktop manifest; building." >&2
  echo "should_build=true"
  echo "previous_tag="
  exit 0
fi

echo "Comparing $previous_tag..$current_tag for desktop-relevant changes" >&2
# No `|| true` here: an empty diff still exits 0, so a non-zero status
# means git itself failed (bad revision, shallow history). Swallowing
# that would read as "no changes" and resolve to should_build=false,
# silently shipping a stale desktop; let `set -e` abort instead so the
# workflow fails loudly.
changed="$(git diff --name-only "$previous_tag" "$current_tag" -- "${rebuild_paths[@]}")"

if [[ -n "$changed" ]]; then
  echo "Desktop-relevant changes since $previous_tag:" >&2
  echo "$changed" >&2
  echo "should_build=true"
else
  echo "No desktop-relevant changes since $previous_tag; skipping build." >&2
  echo "should_build=false"
fi
echo "previous_tag=$previous_tag"
