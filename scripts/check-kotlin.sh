#!/usr/bin/env bash
# Lint every tracked Kotlin file with the pinned ktlint and detekt.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT

bun scripts/git-path-list.ts tracked . '*.kt' '*.kts' >"$tools/tracked"
kotlin_files=()
while IFS= read -r -d '' file; do
  # detekt takes one string and splits it into paths at these characters.
  if [[ $file == *[,\;]* ]]; then
    echo "detekt cannot read a path with a comma or semicolon; rename $file" >&2
    exit 1
  fi
  # The prefix keeps a file name that starts with a dash from being an option.
  kotlin_files+=("./$file")
done <"$tools/tracked"
if ((${#kotlin_files[@]} == 0)); then
  echo "No tracked Kotlin files found" >&2
  exit 1
fi

if ! java -version >/dev/null 2>&1; then
  echo "ktlint and detekt need Java; install a JDK and put java on PATH" >&2
  exit 1
fi
RUNNER_TEMP="$tools" bash scripts/ci/source-tools.sh kotlin

echo "Linting ${#kotlin_files[@]} Kotlin files"
status=0
"$tools/source-tools/ktlint" "${kotlin_files[@]}" || status=1
detekt_input=$(
  IFS=,
  echo "${kotlin_files[*]}"
)
java -jar "$tools/source-tools/detekt.jar" --input "$detekt_input" || status=1
exit "$status"
