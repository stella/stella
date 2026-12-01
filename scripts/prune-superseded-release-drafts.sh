#!/usr/bin/env bash
# Deletes the draft application releases that a published final release
# supersedes. Every cut creates its release as a draft, and only the candidate
# that reaches its channel is published: an RC replaced by a later RC, or a
# final whose promotion failed, stays a draft. Once vX.Y.Z is published, no
# draft at or below that version will be published, so each one is deleted.
# Drafts of a newer version are left alone: they may still be in flight. Git
# tags are not touched; they stay the record of every cut.
set -euo pipefail
repo="${1:?repository is required}"
published="${2:?published release tag is required}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || exit 2
[[ "$published" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 2
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
gh_retry_script="${GH_RETRY_SCRIPT:-$script_dir/gh-retry.sh}"

# Only a token with push access sees drafts.
releases=$(bash "$gh_retry_script" api --paginate --slurp "repos/$repo/releases?per_page=100")
superseded=$(jq -r --arg published "$published" '
  def core: ltrimstr("v") | split("-")[0] | split(".") | map(tonumber);
  ($published | core) as $ceiling
  | [.[][]
      | select(.draft == true
          and (.tag_name | test("^v[0-9]+\\.[0-9]+\\.[0-9]+(-rc\\.[1-9][0-9]*)?$"))
          and .tag_name != $published
          and (.tag_name | core) <= $ceiling)]
  | sort_by(.created_at)
  | .[]
  | "\(.id) \(.tag_name)"
' <<< "$releases")

failed=0
while read -r id tag; do
  [[ -n "$id" ]] || continue
  status_file=$(mktemp)
  if GH_RETRY_STATUS_FILE="$status_file" bash "$gh_retry_script" api --method DELETE \
    "repos/$repo/releases/$id" >/dev/null; then
    echo "Deleted superseded draft release $tag"
  elif [[ "$(cut -d' ' -f1 "$status_file" 2>/dev/null)" == 404 ]]; then
    echo "Superseded draft release $tag is already gone"
  else
    echo "::warning::Could not delete superseded draft release $tag ($id)" >&2
    failed=1
  fi
  rm -f "$status_file"
done <<< "$superseded"
exit "$failed"
