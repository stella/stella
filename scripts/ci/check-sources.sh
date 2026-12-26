#!/usr/bin/env bash
# Pass a base revision to inspect complete changed files, or --all for an audit.
set -euo pipefail
base=${1:?expected a base revision or --all}
paths=$(mktemp)
trap 'rm -f "$paths"' EXIT
if [[ $base == --all ]]; then
  git ls-files -z >"$paths"
else
  git diff --no-renames --name-only --diff-filter=AMT -z "$base" -- >"$paths"
fi
shell_files=()
swift_files=()
sql_files=()
while IFS= read -r -d '' file; do
  case "$file" in
    *.sh) shell_files+=("./$file") ;;
    *.swift) swift_files+=("./$file") ;;
    scripts/fixtures/*) ;;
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
if ((${#sql_files[@]})); then
  tools sql "${2:-}"
  sqlfluff lint --ignore-local-config --config .sqlfluff "${sql_files[@]}"
fi
