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
# Usage: prefetch-comparison-objects.sh [--history[=<since>]] [<commit>...]
#          [-- <path>...]
# Covers HEAD's parents (past the first, a merge's own heads), the tips of
# origin/main and of the pull request's base branch (origin/$GITHUB_BASE_REF),
# which differ for a stacked pull request, $CI_COMPARISON_BASE when set, the
# base the event payload records (a pull request's can trail all of the above),
# the merge bases of each of those with HEAD and with each merged head, and
# every named commit, which must resolve in a partial clone. Paths limit the
# fetch to the files a sparse checkout's reads stay within, and cover HEAD as
# well. Before a first checkout there is no HEAD, and the named commits alone
# count.
# --history adds both sides of every change those commits' histories made to
# the paths, which it requires, so `git log -p` over one of them stays local
# too; <since> is a date `git log --since` takes, and limits how far back.

resolve() {
  # The variable, not the option: Git before 2.45 rejects the option, and a
  # complete clone there has nothing to fetch.
  GIT_NO_LAZY_FETCH=1 git rev-parse --verify --quiet --end-of-options \
    "$1^{commit}" 2>/dev/null
}

promisor=""
# Exit 1 means no remote has the setting; any other failure stops the run.
promisors="$(git config --type=bool --get-regexp '^remote\..+\.promisor$')" || {
  status=$?
  ((status == 1)) || exit "$status"
}
while read -r key value; do
  if [[ "$value" == true ]]; then
    promisor="${key#remote.}"
    promisor="${promisor%.promisor}"
    break
  fi
done <<< "$promisors"
# A shallow checkout can lack a named commit; its caller fetches that itself.
if [[ -z "$promisor" ]]; then
  echo "Not a partial clone: every object is local."
  exit 0
fi

commits=()
paths=()
history=false
since=""
while [[ $# -gt 0 ]]; do
  ref="$1"
  shift
  if [[ "$ref" == --history || "$ref" == --history=?* ]]; then
    history=true
    since="${ref#--history}"
    since="${since#=}"
    continue
  fi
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
if [[ "$history" == true && ${#paths[@]} -eq 0 ]]; then
  echo "::error::--history requires paths: every path's history is a full clone" >&2
  exit 2
fi

head="$(resolve HEAD)" || head=""
# Optional defaults: no HEAD, a shallow or parentless HEAD and an event
# without a base branch have none of them.
parents="$([[ -z "$head" ]] || git log -1 --format=%P HEAD)"
tips=(HEAD)
for parent in $parents; do
  commits+=("$parent")
  [[ "$parent" == "${parents%% *}" ]] || tips+=("$parent")
done
base_refs=(origin/main "${CI_COMPARISON_BASE:-}")
if [[ -n "${GITHUB_BASE_REF:-}" && "$GITHUB_BASE_REF" != main ]]; then
  base_refs+=("origin/$GITHUB_BASE_REF")
fi
if [[ -n "$head" && -n "${GITHUB_EVENT_PATH:-}" && ! -f "$GITHUB_EVENT_PATH" ]]; then
  echo "::warning::No event payload at ${GITHUB_EVENT_PATH}: the base it records is not covered." >&2
elif [[ -n "$head" && -n "${GITHUB_EVENT_PATH:-}" ]]; then
  # Only a string in either place is a recorded base; a payload of any other
  # shape has none. What is left to fail is a file that is not one JSON value.
  if ! event_base="$(jq -rn \
    '[inputs] | if length == 1 then .[0] else error("expected one value") end
      | (.merge_group.base_sha)? // (.pull_request.base.sha)? | strings' \
    "$GITHUB_EVENT_PATH")"; then
    echo "::error::Cannot read the event payload ${GITHUB_EVENT_PATH} as JSON" >&2
    exit 1
  fi
  base_refs+=("$event_base")
fi
for ref in "${base_refs[@]}"; do
  if [[ -z "$head" || -z "$ref" ]] || ! base="$(resolve "$ref")"; then
    continue
  fi
  commits+=("$base")
  for tip in "${tips[@]}"; do
    if fork_point="$(git merge-base "$base" "$tip")"; then
      commits+=("$fork_point")
    fi
  done
done
if [[ ${#commits[@]} -eq 0 ]]; then
  echo "No comparison commits: nothing to fetch."
  exit 0
fi

# Without paths, a blob HEAD shares is local, because the full checkout wrote
# it: only the paths a commit holds differently can lack theirs. Named paths
# can reach outside a sparse checkout's cone, where HEAD's own blobs are
# missing too, so every blob under them counts. Both list trees alone. A tree
# that cannot be read fails the whole listing: errexit does not reach here.
comparison_blobs() {
  local commit
  if [[ "$history" == true ]]; then
    # The full history holds every change a simplified one shows, whichever
    # of the paths the reader names.
    git log --full-history --raw --no-abbrev --no-renames --format= \
      ${since:+"--since=$since"} ${head:+"$head"} "${commits[@]}" -- \
      "${paths[@]}" |
      awk '/^:/ {
        if ($1 != ":160000" && $3 !~ /^0+$/) print $3
        if ($2 != "160000" && $4 !~ /^0+$/) print $4
      }' || return
  fi
  if [[ -n "$head" && ${#paths[@]} -eq 0 ]]; then
    for commit in "${commits[@]}"; do
      git diff-tree -r --raw --no-abbrev --no-renames HEAD "$commit" |
        awk '$2 != "160000" && $4 !~ /^0+$/ { print $4 }' || return
    done
    return
  fi
  for commit in ${head:+"$head"} "${commits[@]}"; do
    git ls-tree -r --format='%(objecttype) %(objectname)' "$commit" -- \
      ${paths[@]+"${paths[@]}"} |
      awk '$1 == "blob" { print $2 }' || return
  done
}

# The variable here too: Git before 2.45 ignores it and fetches each missing
# blob during the scan, which leaves none to list.
missing_blobs() {
  comparison_blobs |
    sort -u |
    GIT_NO_LAZY_FETCH=1 git cat-file --batch-check='%(objectname)' |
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
missing="$(missing_blobs)"
if [[ -n "$missing" ]]; then
  echo "::error::${promisor} did not supply every comparison blob" >&2
  exit 1
fi
