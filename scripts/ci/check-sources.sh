#!/usr/bin/env bash
# Pass a base revision to inspect complete changed files, or --all for an audit.
set -euo pipefail
base=${1:?expected a base revision or --all}
paths=$(mktemp)
trap 'rm -f "$paths" "$paths.docker" "$paths.kotlin"' EXIT
docker=false
kotlin=false
if [[ $base == --all ]]; then
  bun "$(dirname "$0")/tracked-sources.ts" >"$paths"
  docker=true
  kotlin=true
else
  git diff --no-renames --name-only --diff-filter=AMT -z "$base" -- >"$paths"
  # A Dockerfile, its lint, the file listing or the pinned tool that changed or
  # is gone checks every Dockerfile.
  git diff --no-renames --name-only "$base" -- '*Dockerfile' '*Dockerfile.*' '.hadolint.y*ml' \
    scripts/check-hadolint.sh scripts/ci/check-sources.sh scripts/ci/source-tools.sh \
    scripts/git-path-list.ts packages/scripts/src/git-tracked-paths.ts >"$paths.docker"
  if [[ -s $paths.docker ]]; then docker=true; fi
  # The same holds for Kotlin files; ktlint reads its style from .editorconfig.
  git diff --no-renames --name-only "$base" -- '*.kt' '*.kts' '*.editorconfig' \
    scripts/check-kotlin.sh scripts/ci/check-sources.sh scripts/ci/source-tools.sh \
    scripts/git-path-list.ts packages/scripts/src/git-tracked-paths.ts >"$paths.kotlin"
  if [[ -s $paths.kotlin ]]; then kotlin=true; fi
fi
shell_files=()
swift_files=()
sql_files=()
migrations=()
while IFS= read -r -d '' file; do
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
  # -x reads the file that a `shellcheck source=` directive names.
  shellcheck -x "${shell_files[@]}"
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
if [[ $kotlin == true ]]; then
  bash scripts/check-kotlin.sh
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
