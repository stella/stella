#!/usr/bin/env bash
# The startup bundle gates (scripts/bundle-startup-gates.ts) over the build in
# apps/web/dist. A committed budget is cumulative: main can drift past it
# through many small changes. When only the budgets fail, this builds the
# checkout's first parent (the merge base of a pull request's test merge, the
# previous commit of a merge group or push) the same way and judges the change
# by its own growth over it. Within budget, nothing extra is built.
set -eo pipefail
bun scripts/bundle-baseline.ts --self-test
request="$RUNNER_TEMP/bundle-startup-base-request"
rm -f "$request"
status=0
bun --preload ./scripts/offline-network-preload.ts scripts/bundle-baseline.ts --check --base-request "$request" || status=$?
if [[ ! -f "$request" ]]; then
  exit "$status"
fi

workspace=$(pwd)
# A shallow checkout still records its parents in the commit object.
head_commit=$(git cat-file -p HEAD)
base_sha=$(awk '/^parent / { print $2; exit }' <<<"$head_commit")
if [[ ! "$base_sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error title=Startup bundle merge base::HEAD has no parent to measure." >&2
  exit 1
fi
base_dir="$RUNNER_TEMP/bundle-startup-base"
base_totals="$RUNNER_TEMP/bundle-startup-base.json"
echo "Measuring the startup bundle of merge base $base_sha"
bash scripts/retry.sh git fetch --no-tags --depth=1 origin "$base_sha"
git worktree add --detach "$base_dir" "$base_sha"
trap 'git worktree remove --force "$base_dir"' EXIT
(
  cd "$base_dir"
  cp apps/web/.env.example apps/web/.env
  bash "$workspace/scripts/retry.sh" bun ci --ignore-scripts
  bash "$workspace/.github/actions/build-e2e-web/build.sh"
)
bun scripts/bundle-baseline.ts --measure-startup "$base_dir/apps/web/dist" "$base_totals"
bun --preload ./scripts/offline-network-preload.ts scripts/bundle-baseline.ts --check --base "$base_totals"
