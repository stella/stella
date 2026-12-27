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
readonly rust_image="docker.io/library/rust:1.100.1-bookworm@sha256:ee8a3230f0354f37138a93947f3e75893448215e160623e125340aa2da114b1d"
readonly bun_image="docker.io/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d"
readonly platform="linux/amd64"

if [[ $# -ne 1 || ! "$1" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  printf 'usage: %s <package-directory-name>\n' "$0" >&2
  exit 2
fi

readonly package="$1"
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly repo_dir
readonly crate_dir="${repo_dir}/packages/${package}"

pinned_rust_version="$(sed -n 's/^channel = "\([^"]*\)"/\1/p' "${crate_dir}/rust-toolchain.toml")"
readonly pinned_rust_version
pinned_bun_version="$(sed -n 's/^[[:space:]]*"packageManager"[[:space:]]*:[[:space:]]*"bun@\([^"]*\)"[[:space:]]*,\{0,1\}[[:space:]]*$/\1/p' "${repo_dir}/package.json")"
readonly pinned_bun_version
if [[ -z "${pinned_bun_version}" ]]; then
  printf '%s could not read the Bun pin: package.json needs a "packageManager": "bun@<version>" line.\n' "$0" >&2
  exit 2
fi
if [[ "${rust_image}" != *":${pinned_rust_version}-bookworm@sha256:"* ]]; then
  printf '%s pins Rust %s, but rust-toolchain.toml pins %s. Update rust_image (tag and digest) with the toolchain.\n' \
    "$0" "${rust_image}" "${pinned_rust_version}" >&2
  exit 2
fi
if [[ "${bun_image}" != *":${pinned_bun_version}-slim@sha256:"* ]]; then
  printf '%s pins %s, but package.json pins Bun %s. Update bun_image (tag and digest) with it.\n' \
    "$0" "${bun_image}" "${pinned_bun_version}" >&2
  exit 2
fi

if ! command -v docker >/dev/null 2>&1; then
  printf 'The container build needs Docker (or a compatible runtime such as OrbStack) on PATH.\n' >&2
  exit 2
fi

# Preserve existing per-package caches, including the recording-wasm name.
readonly volume_prefix="stella-${package%-wasm}-wasm-rust-${pinned_rust_version}"

# No repository or package inputs in the build context. Run by image ID so
# concurrent builds can refresh the local tag without changing this invocation.
image_id="$(docker build --quiet --platform "${platform}" \
  --tag "stella-wasm-toolchain:rust-${pinned_rust_version}-bun-${pinned_bun_version}" \
  - <<EOF
FROM ${bun_image} AS bun
FROM ${rust_image}
COPY --from=bun /usr/local/bin/bun /opt/bun/bun
RUN rustup target add wasm32-unknown-unknown
EOF
)"
readonly image_id
if [[ ! "${image_id}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf 'Docker did not return a toolchain image ID.\n' >&2
  exit 1
fi

docker run --pull=never --rm --platform "${platform}" \
  --volume "${repo_dir}:/stella" \
  --volume "${volume_prefix}-cargo:/cache/cargo" \
  --volume "${volume_prefix}-target:/cache/target" \
  --env CARGO_HOME=/cache/cargo \
  --env CARGO_TARGET_DIR=/cache/target \
  --env "PATH=/cache/cargo/bin:/opt/bun:/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  --workdir "/stella/packages/${package}" \
  "${image_id}" \
  bash scripts/build-wasm.sh
