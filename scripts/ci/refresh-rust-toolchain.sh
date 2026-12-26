#!/usr/bin/env bash
# Resolve the official stable channel and its matching multi-platform image.
# Accept a local manifest, cutoff and image digest for offline verification.
set -euo pipefail

current=$(sed -n 's/^channel = "\([0-9.]*\)"/\1/p' apps/desktop/rust-toolchain.toml)
manifest=${1:-}
if [[ -z $manifest ]]; then
  manifest="${RUNNER_TEMP:?}/channel-rust-stable.toml"
  bash scripts/retry.sh curl -fsSL --max-time 60 https://static.rust-lang.org/dist/channel-rust-stable.toml -o "$manifest"
fi
cutoff=${2:-$(date -u -d '5 days ago' +%F)}
release=$(sed -n 's/^date = "\([0-9-]*\)"/\1/p' "$manifest")
next=$(sed -n '/^\[pkg.rust\]$/,/^\[/s/^version = "\([0-9.]*\) .*/\1/p' "$manifest")
version='^[0-9]+\.[0-9]+\.[0-9]+$'
[[ $current =~ $version && $next =~ $version && $release =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || {
  echo 'Missing or invalid Rust release metadata' >&2
  exit 1
}
if [[ $release > $cutoff || $current == "$next" ]]; then
  echo "No eligible Rust update ($next released $release)"
  exit 0
fi
printf '%s\n' "$current" "$next" | sort -V -C || {
  echo "Refusing Rust downgrade from $current to $next" >&2
  exit 1
}
digest=${3:-}
if [[ -z $digest ]]; then
  image="docker.io/library/rust:$next-bookworm"
  digest=$(bash scripts/retry.sh docker buildx imagetools inspect "$image" | awk '$1 == "Digest:" {print $2}')
fi
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || {
  echo 'Expected one image index digest' >&2
  exit 1
}

# Change only version-bearing declarations, never arbitrary dotted numbers.
export CURRENT_RUST="$current" NEXT_RUST="$next" NEXT_DIGEST="$digest"
perl -pi -e '
  s/((?:toolchain: |RUSTUP_TOOLCHAIN: |RUSTUP_TOOLCHAIN=|channel = "|Rust |cargo \+|rustc \+|PINNED_VERSION = "))\Q$ENV{CURRENT_RUST}\E\b/$1$ENV{NEXT_RUST}/g;
  s/rust:\Q$ENV{CURRENT_RUST}\E-bookworm\@sha256:[a-f0-9]{64}/rust:$ENV{NEXT_RUST}-bookworm\@$ENV{NEXT_DIGEST}/g;
' .github/workflows/*.yml apps/desktop/rust-toolchain.toml packages/*/rust-toolchain.toml \
  scripts/rust-toolchain-pins.test.ts scripts/build-wasm-container.sh scripts/ci-service-images.json \
  docker/audit/Dockerfile packages/pdf-engine/build.sh packages/pdf-engine/editor/build.sh
for file in scripts/build-wasm-container.sh scripts/ci-service-images.json docker/audit/Dockerfile; do
  grep -Fq "rust:$next-bookworm@$digest" "$file"
done
