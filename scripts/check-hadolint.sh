#!/usr/bin/env bash
# Lint every tracked Dockerfile with the pinned Hadolint; warnings fail.
# Outside CI, HADOLINT_BIN runs an installed binary instead of the pinned one.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT

bun scripts/git-path-list.ts tracked . '*Dockerfile' '*Dockerfile.*' \
  ':(exclude)*.dockerignore' >"$tools/tracked"
dockerfiles=()
while IFS= read -r -d '' file; do
  # The prefix keeps a file name that starts with a dash from being an option.
  dockerfiles+=("./$file")
done <"$tools/tracked"
if ((${#dockerfiles[@]} == 0)); then
  echo "No tracked Dockerfiles found" >&2
  exit 1
fi

if [[ -n ${HADOLINT_BIN:-} ]]; then
  if [[ -n ${CI:-} ]]; then
    echo "CI lints with the pinned Hadolint; unset HADOLINT_BIN" >&2
    exit 1
  fi
  if [[ ! -f $HADOLINT_BIN || ! -x $HADOLINT_BIN ]]; then
    echo "HADOLINT_BIN is not an executable file: $HADOLINT_BIN" >&2
    exit 1
  fi
  hadolint=$HADOLINT_BIN
else
  RUNNER_TEMP="$tools" bash scripts/ci/source-tools.sh docker
  hadolint="$tools/source-tools/hadolint"
fi

echo "Linting ${#dockerfiles[@]} Dockerfiles"
"$hadolint" --failure-threshold warning "${dockerfiles[@]}"
