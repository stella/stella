#!/usr/bin/env bash
# Attach the immutable comparison and any notice before the digest is uploaded.
set -euo pipefail
dir="$RUNNER_TEMP/ci-failures"
digest="$dir/ci-failures.json"
[[ -s "$digest" ]] || exit 0
api() { bash "$GH_RETRY_SCRIPT" api --allow-escape-sequences "repos/$GITHUB_REPOSITORY/$1"; }

jq -e 'any(.failures[].tests[]; true)' "$digest" >/dev/null || exit 0
# Only independent main-based changes. Cap below GitHub's comparison
# limits so truncated files or commits cannot establish independence.
read -r number base head < <(jq -r '
  .pull_request | select(.base.ref == "main" and .head.repo.id == .base.repo.id)
  | [.number,.base.sha,.head.sha] | @tsv' "$GITHUB_EVENT_PATH") || exit 0
api "compare/$base...$head" > "$dir/comparison.json"
jq --argjson pr "$number" --slurpfile comparison "$dir/comparison.json" '
  $comparison[0] as $c |
  if ($c.files | length) > 0 and ($c.files | length) < 300
    and $c.total_commits > 0 and $c.total_commits == ($c.commits | length)
  then .change = {pr:$pr, commits:[$c.commits[].sha],
    files:[$c.files[] | .filename, (.previous_filename // empty)]}
  else . end' "$digest" > "$dir/record.json"
mv "$dir/record.json" "$digest"

jq -e .change "$digest" >/dev/null || exit 0
api 'actions/artifacts?name=ci-failures&per_page=50' > "$dir/recent.json"
# One page, at most six small downloads. Read just the digest, never
# extract other runs' files into the workspace.
jq -r --arg run "$GITHUB_RUN_ID" '
  [.artifacts[] | select((.created_at | fromdateiso8601) >= now - 6*3600 and .expired == false and .size_in_bytes < 1048576
    and (.workflow_run.id | tostring) != $run)]
  | sort_by(.created_at) | reverse | .[:6] | reverse[] | [.id,.workflow_run.id] | @tsv' \
  "$dir/recent.json" > "$dir/ids"
prior=()
while read -r id run; do
  [[ $id =~ ^[0-9]+$ && $run =~ ^[0-9]+$ ]] || continue
  if api "actions/artifacts/$id/zip" > "$dir/previous.zip" &&
    unzip -p "$dir/previous.zip" ci-failures.json | head -c 4194304 > "$dir/$run.json" &&
    jq -e --arg run "$run" '.run_id == $run and .change != null' "$dir/$run.json" >/dev/null; then
    prior+=("$dir/$run.json")
  fi
done < "$dir/ids"
bun "$(dirname "$0")/../ci-failure-digest.ts" recurrence "$digest" "${prior[@]}"
