#!/usr/bin/env bash
# Deletes the digest-tagged copies in the CI mirror that main no longer pins.
# A pull request's mirror run publishes a new digest under the tag
# sha256-<hex> before review (scripts/ci-mirror-service-images.sh). Once such
# a copy is older than the retention period and main's pin list does not pin
# its digest, CI no longer resolves it. A version is deleted only when every
# tag it carries is its own digest tag: a reviewed tag (the upstream tag that
# push and scheduled mirror runs publish) and an untagged version (a platform
# image inside an index) are never touched.
set -euo pipefail
owner="${1:?owner is required}"
inventory="${2:?pin list is required}"
days="${3:?retention in days is required}"
mode="${4:-dry-run}"
[[ "$owner" =~ ^[A-Za-z0-9-]+$ ]] || exit 2
[[ "$days" =~ ^[1-9][0-9]{0,2}$ ]] || exit 2
[[ "$mode" == dry-run || "$mode" == apply ]] || exit 2
max_deletions="${PRUNE_MAX_DELETIONS:-100}"
[[ "$max_deletions" =~ ^[1-9][0-9]{0,3}$ ]] || exit 2
now="${PRUNE_NOW:-$(date -u +%s)}"
[[ "$now" =~ ^[0-9]+$ ]] || exit 2
cutoff=$((now - days * 86400))
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
gh_retry_script="${GH_RETRY_SCRIPT:-$script_dir/gh-retry.sh}"

pinned=$(jq -c '[.[].source | split("@")[1]]' "$inventory")
names=$(jq -r '[.[].name] | unique | .[]' "$inventory")
deleted=0
failed=0
for name in $names; do
  [[ "$name" =~ ^[a-z0-9]+([.-][a-z0-9]+)*$ ]] || exit 2
  package="ci-mirror%2F$name"
  status_file=$(mktemp)
  if ! versions=$(GH_RETRY_STATUS_FILE="$status_file" bash "$gh_retry_script" api --paginate --slurp \
    "orgs/$owner/packages/container/$package/versions?per_page=100"); then
    if [[ "$(cut -d' ' -f1 "$status_file" 2>/dev/null)" == 404 ]]; then
      echo "No mirror package for $name"
      rm -f "$status_file"
      continue
    fi
    echo "::error::Could not list the mirror versions of $name" >&2
    rm -f "$status_file"
    exit 1
  fi
  rm -f "$status_file"
  candidates=$(jq -r --argjson pinned "$pinned" --argjson cutoff "$cutoff" '
    .[][]
    | . as $version
    | select(($version.id | type) == "number")
    | select(($version.name | type) == "string" and ($version.name | test("^sha256:[a-f0-9]{64}$")))
    | ($version.metadata.container.tags // []) as $tags
    | select(($tags | length) > 0)
    | select($tags | all(. == ("sha256-" + ($version.name | ltrimstr("sha256:")))))
    | select(($pinned | index($version.name)) == null)
    | select(($version.created_at | fromdateiso8601) < $cutoff)
    | "\($version.id) \($version.name)"
  ' <<< "$versions")
  while read -r id digest; do
    [[ -n "$id" ]] || continue
    if ((deleted >= max_deletions)); then
      echo "::warning::Stopped after $max_deletions deletions; the next run continues" >&2
      exit "$failed"
    fi
    deleted=$((deleted + 1))
    if [[ "$mode" == dry-run ]]; then
      echo "Would delete $name@$digest"
      continue
    fi
    status_file=$(mktemp)
    if GH_RETRY_STATUS_FILE="$status_file" bash "$gh_retry_script" api --method DELETE \
      "orgs/$owner/packages/container/$package/versions/$id" >/dev/null; then
      echo "Deleted $name@$digest"
    elif [[ "$(cut -d' ' -f1 "$status_file" 2>/dev/null)" == 404 ]]; then
      echo "$name@$digest is already gone"
    else
      echo "::warning::Could not delete $name@$digest ($id)" >&2
      failed=1
    fi
    rm -f "$status_file"
  done <<< "$candidates"
done
exit "$failed"
