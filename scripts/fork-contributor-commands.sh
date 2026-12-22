#!/usr/bin/env bash
#
# Runs the pre-push commands CONTRIBUTING.md gives fork contributors, the way
# a fresh fork clone runs them: a separate worktree of this commit, a plain
# `bun install`, then `bun run autofix --base HEAD` and the derived
# `bun run verify --list --base HEAD` plan. Scoping to `--base HEAD` keeps the
# smoke runtime independent of PR diff size while exercising the full fresh-
# worktree install, autofix, and verify-plan harness.
#
# Usage: bash scripts/fork-contributor-commands.sh
set -euo pipefail

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/fork-contributor.XXXXXX")"
checkout="$work/checkout"
cleanup() {
  git -C "$repo" worktree remove --force "$checkout" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

git -C "$repo" worktree add --quiet --detach "$checkout" HEAD

# A fork clone has its submodules; reuse this checkout's copies instead of
# fetching them again.
submodules=""
if [[ -f "$checkout/.gitmodules" ]]; then
  # Exit 1 means no submodule is configured; any other failure stops the run.
  submodules="$(git config --file "$checkout/.gitmodules" --get-regexp '^submodule\..*\.path$')" || {
    status=$?
    ((status == 1)) || exit "$status"
  }
fi
while read -r key path; do
  [[ -n "$key" ]] || continue
  name="${key#submodule.}"
  name="${name%.path}"
  if [[ -e "$repo/$path/.git" ]]; then
    git -C "$checkout" config "submodule.$name.url" "$repo/$path"
  fi
done <<< "$submodules"
git -C "$checkout" -c protocol.file.allow=always submodule update --init --quiet

cd "$checkout"
# A fork clone has none of the CI job's state: the generated-source manifest
# belongs to the job's own checkout, and an install never sees a token.
unset CI_GENERATED_SOURCES_MANIFEST
export NPM_TOKEN=""
# A contributor install runs the lifecycle scripts.
bash scripts/retry.sh bun install --frozen-lockfile
bun run autofix --base HEAD
bun run verify --list --base HEAD
