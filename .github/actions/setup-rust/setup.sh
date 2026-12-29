#!/usr/bin/env bash
set -euf -o pipefail

# rustup uses the same exit status for network and configuration errors, and
# says "nonexistent" for any refused manifest. So the HTTP status decides
# first, then the words of a wrong pin; every other failed download is
# temporary and signalled to retry.sh.
if [[ ${1:-} == install ]]; then
  shift
  log=$(mktemp)
  trap 'rm -f "$log"' EXIT
  if rustup toolchain install "$@" 2>&1 | tee "$log"; then
    exit 0
  fi
  if grep -Eiq 'status code: (408|429|5[0-9]{2})' "$log"; then
    exit 75
  fi
  if grep -Eiq 'status code: 4[0-9]{2}|no release found|nonexistent rust version|unavailable for download' "$log"; then
    exit 1
  fi
  if grep -Eiq 'could not download|error downloading|checksum failed' "$log"; then
    exit 75
  fi
  exit 1
fi

# A stable channel with the same version does not satisfy rust-toolchain.toml.
# Probe the named toolchain without triggering an implicit installation.
ready() {
  local installed target component
  rustup run "$TOOLCHAIN" rustc --version >/dev/null 2>&1 || return 1
  installed=$(rustup component list --toolchain "$TOOLCHAIN" --installed) || return 1
  for target in ${TARGETS//,/ }; do
    grep -Fxq "rust-std-$target" <<<"$installed" || return 1
  done
  for component in ${COMPONENTS//,/ }; do
    grep -Eq "^$component-" <<<"$installed" || return 1
  done
}

if ! ready; then
  flags=("$TOOLCHAIN" --profile minimal --no-self-update --force-non-host)
  for target in ${TARGETS//,/ }; do flags+=(--target "$target"); done
  for component in ${COMPONENTS//,/ }; do flags+=(--component "$component"); done
  RETRY_ATTEMPTS=3 RETRY_ONLY_EXIT_CODES=75 RETRY_ATTEMPT_TIMEOUT_SECONDS=140 bash "$GITHUB_ACTION_PATH/../../../scripts/retry.sh" bash "$0" install "${flags[@]}"
fi

rustup default "$TOOLCHAIN" --force-non-host
version=$(rustc +"$TOOLCHAIN" --version --verbose)
echo "$version"
date=$(sed -n 's/^commit-date: //p' <<<"$version")
hash=$(sed -n 's/^commit-hash: //p' <<<"$version")
echo "cachekey=${date//-/}${hash:0:4}" >>"$GITHUB_OUTPUT"
{
  echo "CARGO_HOME=${CARGO_HOME:-${USERPROFILE:-$HOME}/.cargo}"
  echo "CARGO_INCREMENTAL=${CARGO_INCREMENTAL-0}"
  echo "CARGO_TERM_COLOR=${CARGO_TERM_COLOR-always}"
} >>"$GITHUB_ENV"
