#!/usr/bin/env bash
set -euo pipefail

# A blobless partial clone (CI's checkout, and a `git fetch` into one) holds
# only the blobs a checkout wrote. A read of another commit's files (rename
# detection, `git show <commit>:<path>`, an archive) makes Git fetch each
# missing blob on demand: a network round trip per object, with no retry and
# no deadline. This fetches every blob the comparison commits lack in one
# round trip, so those reads stay local. In a workflow, run it through
# scripts/retry.sh in a step with its own timeout-minutes, after the checkout
# or fetch that brought the commits in.
#
# Usage: prefetch-comparison-objects.sh [<commit>...] [-- <path>...]
# Covers HEAD's first parent, the base branch tip (origin/$GITHUB_BASE_REF,
# else origin/main), its merge base with HEAD, $CI_COMPARISON_BASE when set,
# and every named commit, which must resolve. Paths limit the fetch to the
# files a sparse checkout's reads stay within. Before a first checkout (no
# HEAD), it fetches every blob of the named commits under those paths.

promisor=""
while read -r key value; do
  if [[ "$value" == true ]]; then
    promisor="${key#remote.}"
    promisor="${promisor%.promisor}"
    break
  fi
done < <(git config --get-regexp '^remote\..+\.promisor$' || true)
if [[ -z "$promisor" ]]; then
  echo "Not a partial clone: every object is local."
  exit 0
fi

resolve() {
  git rev-parse --verify --quiet --end-of-options "$1^{commit}"
}

commits=()
paths=()
while [[ $# -gt 0 ]]; do
  ref="$1"
  shift
  if [[ "$ref" == -- ]]; then
    paths=("$@")
    break
  fi
  if ! commit="$(resolve "$ref")"; then
    echo "::error::Cannot resolve ${ref} to a commit" >&2
    exit 1
  fi
  commits+=("$commit")
done
head="$(resolve HEAD)" || head=""
# Optional defaults: no HEAD, a shallow or parentless HEAD and an event
# without a base branch have none of them.
parents="$([[ -z "$head" ]] || git log -1 --format=%P HEAD)"
if [[ -n "$parents" ]]; then
  commits+=("${parents%% *}")
fi
if [[ -n "$head" ]] && base_tip="$(resolve "origin/${GITHUB_BASE_REF:-main}")"; then
  commits+=("$base_tip")
  if fork_point="$(git merge-base HEAD "$base_tip")"; then
    commits+=("$fork_point")
  fi
fi
if [[ -n "${CI_COMPARISON_BASE:-}" ]] &&
  planned="$(resolve "$CI_COMPARISON_BASE")"; then
  commits+=("$planned")
fi
if [[ ${#commits[@]} -eq 0 ]]; then
  echo "No comparison commits: nothing to fetch."
  exit 0
fi

# A blob HEAD shares is local: the checkout wrote it (a sparse checkout only
# within its cone, so it names its paths). Only the paths a commit holds
# differently can lack theirs, and listing them reads trees alone.
changed_blobs() {
  local commit
  for commit in "${commits[@]}"; do
    if [[ -n "$head" ]]; then
      git diff-tree -r --raw --no-abbrev --no-renames HEAD "$commit" -- \
        ${paths[@]+"${paths[@]}"} |
        awk '$2 != "160000" && $4 !~ /^0+$/ { print $4 }'
    else
      git ls-tree -r --format='%(objecttype) %(objectname)' "$commit" -- \
        ${paths[@]+"${paths[@]}"} |
        awk '$1 == "blob" { print $2 }'
    fi
  done
}

missing_blobs() {
  changed_blobs |
    sort -u |
    git --no-lazy-fetch cat-file --batch-check='%(objectname)' |
    awk '$2 == "missing" { print $1 }'
}

missing="$(missing_blobs)"
if [[ -z "$missing" ]]; then
  echo "Every blob of ${#commits[@]} comparison commits is local."
  exit 0
fi
echo "Fetching $(wc -l <<<"$missing" | tr -d ' ') blobs from ${promisor}."
# Object IDs, not revisions: noop negotiation keeps Git from treating a blob
# as a commit tip, the way its own lazy fetch does.
git -c fetch.negotiationAlgorithm=noop fetch --quiet --no-tags \
  --no-write-fetch-head --recurse-submodules=no --filter=blob:none --stdin \
  "$promisor" <<<"$missing"
if [[ -n "$(missing_blobs)" ]]; then
  echo "::error::${promisor} did not supply every comparison blob" >&2
  exit 1
fi
