#!/usr/bin/env bash
set -euo pipefail

HADOLINT_VERSION="2.17.0"
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

resolve_hadolint() {
  if [ -n "${HADOLINT_BIN:-}" ] && [ -x "${HADOLINT_BIN}" ]; then
    echo "${HADOLINT_BIN}"
    return 0
  fi

  local os arch asset sha256 cache_dir bin_path
  os="$(uname -s)"
  arch="$(uname -m)"

  case "${os}:${arch}" in
    Linux:x86_64)
      asset="hadolint-linux-x86_64"
      sha256="f6b18723466c74b16396a3d9a7018a7822592978a7246ddb6f4e2de1357706b"
      ;;
    Linux:aarch64 | Linux:arm64)
      asset="hadolint-linux-arm64"
      sha256="10253e832d05a2a0abeae267260d2b046517b7e6249340f55672b6eb300f6ecf"
      ;;
    Darwin:arm64)
      asset="hadolint-macos-arm64"
      sha256="bb33421eb8104943f62039656aeb8396a2fbc129a3f83f658217c54ca10c04f2"
      ;;
    Darwin:x86_64)
      asset="hadolint-macos-x86_64"
      sha256="e72f0589bdc81a19cc83e4f5ca2f8c74be812fc6c158aacc04a3b56cfe944dc4"
      ;;
    *)
      echo "Unsupported platform for pinned hadolint v${HADOLINT_VERSION}: ${os}:${arch}" >&2
      return 1
      ;;
  esac

  cache_dir="${XDG_CACHE_HOME:-${HOME}/.cache}/stella-hadolint/v${HADOLINT_VERSION}"
  bin_path="${cache_dir}/${asset}"

  if [ ! -x "$bin_path" ]; then
    mkdir -p "$cache_dir"
    local url="https://github.com/hadolint/hadolint/releases/download/v${HADOLINT_VERSION}/${asset}"
    curl --fail --silent --show-error --location --retry 3 --output "$bin_path" "$url"
    chmod +x "$bin_path"
  fi

  local actual_sha256
  if command -v sha256sum >/dev/null 2>&1; then
    actual_sha256="$(sha256sum "$bin_path" | awk '{print $1}')"
  else
    actual_sha256="$(shasum -a 256 "$bin_path" | awk '{print $1}')"
  fi

  if [ "$actual_sha256" != "$sha256" ]; then
    echo "SHA-256 mismatch for ${bin_path}: expected ${sha256}, got ${actual_sha256}" >&2
    rm -f "$bin_path"
    return 1
  fi

  echo "$bin_path"
}

mapfile_dockerfiles=()
while IFS= read -r file; do
  case "$file" in
    *.dockerignore | .dockerignore) continue ;;
    "") continue ;;
    *) mapfile_dockerfiles+=("$file") ;;
  esac
done < <(git ls-files '*Dockerfile' 'Dockerfile.*' '*/Dockerfile.*')

if [ "${#mapfile_dockerfiles[@]}" -eq 0 ]; then
  echo "No tracked Dockerfiles found." >&2
  exit 1
fi

hadolint_bin="$(resolve_hadolint)"
echo "Running hadolint v${HADOLINT_VERSION} on ${#mapfile_dockerfiles[@]} tracked Dockerfiles:"
printf '  %s\n' "${mapfile_dockerfiles[@]}"
exec "$hadolint_bin" --failure-threshold warning "${mapfile_dockerfiles[@]}"
