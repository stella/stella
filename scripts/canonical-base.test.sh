#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# expect_base <expected ref or "error"> <remote name=url>...
expect_base() {
  local expected="$1" repo actual status=0 spec
  shift
  repo="$(mktemp -d "$work/repo.XXXXXX")"
  git -C "$repo" init --quiet
  for spec in "$@"; do
    git -C "$repo" remote add "${spec%%=*}" "${spec#*=}"
  done
  actual="$(
    cd "$repo"
    source "$script_dir/canonical-base.sh"
    canonical_base_ref 2>/dev/null
  )" || status=$?
  if [[ "$expected" == "error" ]]; then
    if [[ "$status" -eq 0 ]]; then
      echo "Expected no canonical base for: $*; got $actual" >&2
      exit 1
    fi
    return 0
  fi
  if [[ "$status" -ne 0 || "$actual" != "$expected" ]]; then
    echo "Expected $expected for: $*; got '$actual' (status $status)" >&2
    exit 1
  fi
}

# expect_unreadable <failing git call> <remote name=url>...
# A remote that cannot be read stops the lookup; it is not an absent one.
expect_unreadable() {
  local failing="$1" repo output spec
  shift
  repo="$(mktemp -d "$work/repo.XXXXXX")"
  git -C "$repo" init --quiet
  for spec in "$@"; do
    git -C "$repo" remote add "${spec%%=*}" "${spec#*=}"
  done
  if output="$(
    cd "$repo"
    git() {
      if [[ "$*" == "$failing" ]]; then
        echo "injected failure" >&2
        return 128
      fi
      command git "$@"
    }
    source "$script_dir/canonical-base.sh"
    canonical_base_ref 2>&1
  )"; then
    echo "Expected a failed 'git $failing' to stop the lookup; got $output" >&2
    exit 1
  fi
  if [[ "$output" == *"No remote points at"* ]]; then
    echo "A failed 'git $failing' was reported as a missing remote: $output" >&2
    exit 1
  fi
}

canonical="https://github.com/stella/stella.git"
fork="https://github.com/someone/stella.git"

expect_base origin/main "origin=$canonical"
expect_base origin/main "origin=git@github.com:stella/stella.git"
expect_base origin/main "origin=https://github.com/stella/stella"
expect_base origin/main "origin=$canonical" "upstream=$canonical"
expect_base upstream/main "origin=$fork" "upstream=$canonical"
expect_base canonical/main "origin=$fork" "canonical=ssh://git@github.com/stella/stella.git"
# A look-alike repository name must not count as canonical.
expect_base error "origin=https://github.com/stella/stella-plane.git"
expect_base error "origin=$fork"
expect_base error

expect_unreadable "remote" "origin=$fork" "upstream=$canonical"
expect_unreadable "remote get-url origin" "origin=$fork" "upstream=$canonical"
expect_unreadable "remote get-url broken" "broken=$fork" "upstream=$canonical"

echo "canonical-base: all cases passed"
