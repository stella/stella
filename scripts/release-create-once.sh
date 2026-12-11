#!/usr/bin/env bash
# Creates the GitHub release for a tag unless one already exists, then proves
# that exactly one release carries the tag.
#
# A failed lookup must never read as "absent". gh resolves a draft by its tag
# through a fallback query that can fail on its own, and a step that took that
# failure for absence created a second draft for the same tag. Existence is
# read here from the paginated REST list instead, matched by exact tag_name
# (drafts are listed for a token with push access). A list that cannot be read
# fails the step, and so does a tag that more than one release carries.
#
# Usage: release-create-once.sh <owner/name> <tag> [gh release create options...]
set -euo pipefail
repo="${1:?repository is required}"
tag="${2:?release tag is required}"
shift 2
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || exit 2
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
gh_retry_script="${GH_RETRY_SCRIPT:-$script_dir/gh-retry.sh}"

releases_with_tag() {
  local releases
  releases=$(bash "$gh_retry_script" api --paginate --slurp "repos/$repo/releases?per_page=100")
  # A release created while the list is paged can shift another one onto
  # the next page, so one release may show twice; it is counted once.
  jq -er --arg tag "$tag" '[.[][] | select(.tag_name == $tag)] | unique_by(.id) | length' <<< "$releases"
}

count=$(releases_with_tag)
if ((count == 0)); then
  bash "$gh_retry_script" release create "$tag" "$@" --repo "$repo"
  # The list can trail the create by a moment; absence afterwards is waited
  # out briefly, never answered with another create.
  for delay in 0 5 10 15 20; do
    sleep "$delay"
    count=$(releases_with_tag)
    ((count == 0)) || break
  done
fi
if ((count != 1)); then
  echo "::error::$count GitHub releases carry tag $tag; exactly one must" >&2
  exit 1
fi
echo "GitHub release $tag exists once"
