#!/usr/bin/env bash
# Pass a base revision to inspect complete changed files, or --all for an audit.
set -euo pipefail
base=${1:?expected a base revision or --all}
paths=$(mktemp)
trap 'rm -f "$paths"' EXIT
if [[ $base == --all ]]; then
  bun "$(dirname "$0")/tracked-sources.ts" >"$paths"
else
  git diff --no-renames --name-only --diff-filter=AMT -z "$base" -- >"$paths"
fi
shell_files=()
swift_files=()
sql_files=()
migrations=()
docker=false
while IFS= read -r -d '' file; do
  # A change to a Dockerfile, its lint or the pinned tool checks every Dockerfile.
  case "$file" in
    *Dockerfile | *Dockerfile.* | .hadolint.y*ml) docker=true ;;
    scripts/check-hadolint.sh | scripts/ci/check-sources.sh | scripts/ci/source-tools.sh) docker=true ;;
  esac
  case "$file" in
    *.sh | apps/api/docker/collab) shell_files+=("./$file") ;;
    *.swift) swift_files+=("./$file") ;;
    scripts/fixtures/*) ;;
    apps/api/drizzle/*.sql) migrations+=("./$file") ;;
    *.sql) sql_files+=("./$file") ;;
  esac
done <"$paths"

tools() {
  if [[ ${2:-} == --install ]]; then
    bash scripts/ci/source-tools.sh "$1"
    export PATH="$RUNNER_TEMP/source-tools:$PATH"
  fi
}
if ((${#shell_files[@]})); then
  tools shell "${2:-}"
  shellcheck "${shell_files[@]}"
  shfmt -i 2 -ci -d "${shell_files[@]}"
fi
if ((${#swift_files[@]})); then
  tools swift "${2:-}"
  swiftlint lint --strict --disable-sourcekit --no-cache --config .swiftlint.yml "${swift_files[@]}"
  swiftformat --lint --cache ignore --config .swiftformat "${swift_files[@]}"
fi
if [[ $docker == true ]]; then
  bash scripts/check-hadolint.sh
fi
# Drizzle splits files on exact comment bytes. Formatting a migration can
# turn its --> statement-breakpoint into an ordinary comment.
if ((${#migrations[@]})); then
  bun --bun squawk check "${migrations[@]}"
fi
if ((${#sql_files[@]})); then
  bun --bun squawk check --no-assume-in-transaction "${sql_files[@]}"
  bun --bun squawk format --check "${sql_files[@]}"
fi
