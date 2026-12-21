#!/usr/bin/env bash
# Runs scripts/build-wasm.sh unchanged inside the canonical linux/amd64 Rust
# image, so a host that cannot build the committed WASM itself (macOS, ARM64
# Linux) regenerates generated/ byte for byte as CI does. Needs Docker; on an
# ARM64 host the image runs under emulation.
#
# Docker shares the toolchain layers. Only Cargo and build outputs need
# writable caches, isolated by package and Rust version.
set -euo pipefail

# Official images pinned by digest. The Rust tag must match
# rust-toolchain.toml and the Bun tag the root packageManager; both are checked
# below. bun formats the generated glue as the last build step.
readonly RUST_IMAGE="docker.io/library/rust:1.100.1-bookworm@sha256:e8e9a26557403bec5a37ba8b0c3f57ec0992f984ade7dee820071ab418a86b85"
readonly BUN_IMAGE="docker.io/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d"
readonly PLATFORM="linux/amd64"

if [[ $# -ne 1 || ! "$1" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  printf 'usage: %s <package-directory-name>\n' "$0" >&2
  exit 2
fi

readonly PACKAGE="$1"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly REPO_DIR
readonly CRATE_DIR="${REPO_DIR}/packages/${PACKAGE}"

PINNED_RUST_VERSION="$(sed -n 's/^channel = "\([^"]*\)"/\1/p' "${CRATE_DIR}/rust-toolchain.toml")"
readonly PINNED_RUST_VERSION
PINNED_BUN_VERSION="$(sed -n 's/^[[:space:]]*"packageManager"[[:space:]]*:[[:space:]]*"bun@\([^"]*\)"[[:space:]]*,\{0,1\}[[:space:]]*$/\1/p' "${REPO_DIR}/package.json")"
readonly PINNED_BUN_VERSION
if [[ -z "${PINNED_BUN_VERSION}" ]]; then
  printf '%s could not read the Bun pin: package.json needs a "packageManager": "bun@<version>" line.\n' "$0" >&2
  exit 2
fi
if [[ "${RUST_IMAGE}" != *":${PINNED_RUST_VERSION}-bookworm@sha256:"* ]]; then
  printf '%s pins Rust %s, but rust-toolchain.toml pins %s. Update RUST_IMAGE (tag and digest) with the toolchain.\n' \
    "$0" "${RUST_IMAGE}" "${PINNED_RUST_VERSION}" >&2
  exit 2
fi
if [[ "${BUN_IMAGE}" != *":${PINNED_BUN_VERSION}-slim@sha256:"* ]]; then
  printf '%s pins %s, but package.json pins Bun %s. Update BUN_IMAGE (tag and digest) with it.\n' \
    "$0" "${BUN_IMAGE}" "${PINNED_BUN_VERSION}" >&2
  exit 2
fi

if ! command -v docker >/dev/null 2>&1; then
  printf 'The container build needs Docker (or a compatible runtime such as OrbStack) on PATH.\n' >&2
  exit 2
fi

# Preserve existing per-package caches, including the recording-wasm name.
readonly VOLUME_PREFIX="stella-${PACKAGE%-wasm}-wasm-rust-${PINNED_RUST_VERSION}"

# No repository or package inputs in the build context. Run by image ID so
# concurrent builds can refresh the local tag without changing this invocation.
image_id="$(docker build --quiet --platform "${PLATFORM}" \
  --tag "stella-wasm-toolchain:rust-${PINNED_RUST_VERSION}-bun-${PINNED_BUN_VERSION}" \
  - <<EOF
FROM ${BUN_IMAGE} AS bun
FROM ${RUST_IMAGE}
COPY --from=bun /usr/local/bin/bun /opt/bun/bun
RUN rustup target add wasm32-unknown-unknown
EOF
)"
readonly image_id
if [[ ! "${image_id}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf 'Docker did not return a toolchain image ID.\n' >&2
  exit 1
fi

docker run --rm --platform "${PLATFORM}" \
  --volume "${REPO_DIR}:/stella" \
  --volume "${VOLUME_PREFIX}-cargo:/cache/cargo" \
  --volume "${VOLUME_PREFIX}-target:/cache/target" \
  --env CARGO_HOME=/cache/cargo \
  --env CARGO_TARGET_DIR=/cache/target \
  --env "PATH=/cache/cargo/bin:/opt/bun:/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  --workdir "/stella/packages/${PACKAGE}" \
  "${image_id}" \
  bash scripts/build-wasm.sh
