#!/usr/bin/env bash
# Keep all lookup inputs outside the failure digest upload directory.
set -euo pipefail
dir="$RUNNER_TEMP/ci-recurrence"
digest="$RUNNER_TEMP/ci-failures/ci-failures.json"
[[ -s "$digest" ]] || exit 0
api() { bash "$GH_RETRY_SCRIPT" api --allow-escape-sequences "repos/$GITHUB_REPOSITORY/$1"; }

jq -e 'any(.failures[].tests[]; true)' "$digest" >/dev/null || exit 0
mkdir -p "$dir/index"
if [[ $GITHUB_EVENT_NAME == merge_group ]]; then
  # The queue ref names just the last entry. Use the planner's full walk
  # to main, or decline to infer independence if any link was unavailable.
  read -r prs base head < <(jq -r --slurpfile plan "$RUNNER_TEMP/ci-result-plan.json" '
    $plan[0] as $p | ($p.entry_chain | fromjson) as $entries |
    select(($entries | type) == "array" and ($entries | length) > 0) |
    select(.merge_group.head_ref | contains("/pr-\($entries[0].pr)-")) |
    [($entries | map(.pr) | tojson),$p.target_base_sha,.merge_group.head_sha] | @tsv' "$GITHUB_EVENT_PATH") || exit 0
else
  read -r prs base head < <(jq -r '
    .pull_request | select(.base.ref == "main" and .head.repo.id == .base.repo.id)
    | [([.number]|tojson),.base.sha,.head.sha] | @tsv' "$GITHUB_EVENT_PATH") || exit 0
fi
[[ $base =~ ^[0-9a-f]{40}$ && $head =~ ^[0-9a-f]{40}$ ]] || exit 0
# Cap below the comparison limits. Partial lists cannot establish independence.
api "compare/$base...$head" > "$dir/comparison.json"
jq --argjson prs "$prs" --slurpfile comparison "$dir/comparison.json" '
  $comparison[0] as $c |
  if ($c.files | length) > 0 and ($c.files | length) < 300
    and $c.total_commits > 0 and $c.total_commits == ($c.commits | length)
  then .change = {prs:$prs, commits:[$c.commits[].sha],
    files:[$c.files[] | .filename, (.previous_filename // empty)]}
  else . end' "$digest" > "$dir/record.json"
mv "$dir/record.json" "$digest"
jq -e .change "$digest" >/dev/null || exit 0

# One short-lived index per digest, keyed by its first failed test. The
# name only selects candidates. Always compare complete identities below.
jq '{version,run_id,change,failures:[.failures[]|{tests}]}' "$digest" > "$dir/index/ci-failures.json"
key=$(jq -c '[.failures[].tests[]][0] | [.scope,.file,.name]' "$digest" | sha256sum | cut -d' ' -f1)
echo "key=$key" >> "$GITHUB_OUTPUT"
api "actions/artifacts?name=ci-test-$key&per_page=100" > "$dir/recent.json"
# One page, at most six small matching records, oldest first.
jq -r --arg run "$GITHUB_RUN_ID" '
  [.artifacts[] | select((.created_at | fromdateiso8601) >= now - 6*3600 and .expired == false and .size_in_bytes < 1048576
    and (.workflow_run.id | tostring) != $run)]
  | sort_by(.created_at) | .[:6][] | [.id,.workflow_run.id] | @tsv' \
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
