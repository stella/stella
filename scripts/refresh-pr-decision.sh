#!/usr/bin/env bash
set -euo pipefail

# Decides whether a bot's refresh-pr proposal needs a new commit.
# usage: refresh-pr-decision.sh <branch> <pathspec>...
#
# A workflow that refreshes one reserved branch on every main push would
# otherwise rewrite the proposal each time, and every push disarms its
# auto-merge, so a proposal on a busy main never merges. Outputs:
#   outcome=write   no proposal, or its files differ from the working tree
#   outcome=queued  the proposal is armed or in the merge queue: its head is left alone
#   outcome=current the proposal already carries exactly these files
# plus pull-request-number and head for an existing proposal.

if (($# < 2)); then
  echo "usage: refresh-pr-decision.sh <branch> <pathspec>..." >&2
  exit 2
fi
branch="$1"
shift

gh_retry_script="${GH_RETRY_SCRIPT:-$(dirname "${BASH_SOURCE[0]}")/gh-retry.sh}"

# A pull request added to the merge queue directly has no auto-merge request, so
# both states are read. `gh pr list` does not expose merge queue membership.
proposal="$(bash "$gh_retry_script" api graphql \
  -f owner="${GITHUB_REPOSITORY%/*}" -f name="${GITHUB_REPOSITORY#*/}" -f head="$branch" \
  -f query='query($owner: String!, $name: String!, $head: String!) {
    repository(owner: $owner, name: $name) {
      pullRequests(first: 100, headRefName: $head, baseRefName: "main", states: [OPEN]) {
        nodes { number headRefOid isCrossRepository isInMergeQueue autoMergeRequest { enabledAt } }
      }
    }
  }' \
  --jq '.data.repository.pullRequests.nodes | map(select(.isCrossRepository == false))[0] | if . == null then empty else [.number, .headRefOid, (.isInMergeQueue or .autoMergeRequest != null)] | @tsv end')"

if [[ -z "$proposal" ]]; then
  echo "outcome=write" >> "$GITHUB_OUTPUT"
  exit 0
fi

IFS=$'\t' read -r number head queued <<< "$proposal"
{
  echo "pull-request-number=$number"
  echo "head=$head"
} >> "$GITHUB_OUTPUT"

if [[ "$queued" == "true" ]]; then
  echo "outcome=queued" >> "$GITHUB_OUTPUT"
  echo "Proposal #$number is already queued; leaving its head unchanged."
  exit 0
fi

# The proposal only ever touches the managed paths, so any other file it
# carries also makes it stale.
# Both listings are read before they are compared: a failed one must not pass
# for an empty one, since two empty listings read as current.
desired="$(git diff --name-only -- "$@" | sort)"
existing="$(
  bash "$gh_retry_script" api --paginate --slurp "repos/$GITHUB_REPOSITORY/pulls/$number/files" |
    jq -r '.[][] | "\(.filename)\t\(.status // "modified")"' |
    sort
)"
desired_files=()
existing_entries=()
while IFS= read -r file; do
  [[ -z "$file" ]] || desired_files+=("$file")
done <<< "$desired"
while IFS= read -r entry; do
  [[ -z "$entry" ]] || existing_entries+=("$entry")
done <<< "$existing"

current=true
if [[ "${#desired_files[@]}" -ne "${#existing_entries[@]}" ]]; then
  current=false
else
  for index in "${!desired_files[@]}"; do
    path="${desired_files[$index]}"
    IFS=$'\t' read -r existing_path existing_status <<< "${existing_entries[$index]}"
    if [[ "$path" != "$existing_path" ]]; then
      current=false
      break
    fi
    if [[ ! -e "$path" ]]; then
      if [[ "$existing_status" != "removed" ]]; then
        current=false
        break
      fi
      continue
    fi
    if [[ "$existing_status" == "removed" ]]; then
      current=false
      break
    fi
    # The raw media type serves files past the JSON contents limit (1 MB).
    if ! cmp --silent "$path" <(
      bash "$gh_retry_script" api --method GET \
        -H "Accept: application/vnd.github.raw+json" \
        "repos/$GITHUB_REPOSITORY/contents/$path" -f ref="$head"
    ); then
      current=false
      break
    fi
  done
fi

if [[ "$current" == "true" ]]; then
  echo "outcome=current" >> "$GITHUB_OUTPUT"
  echo "Proposal #$number already contains the current changes."
  exit 0
fi

echo "outcome=write" >> "$GITHUB_OUTPUT"
