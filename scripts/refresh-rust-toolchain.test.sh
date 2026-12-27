#!/usr/bin/env bash
set -euo pipefail
tool="$PWD/scripts/ci/refresh-rust-toolchain.sh"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
cd "$root"
mkdir -p .github/workflows apps/desktop packages/sample packages/pdf-engine/editor scripts docker/audit
echo 'channel = "1.99.0"' >apps/desktop/rust-toolchain.toml
cp apps/desktop/rust-toolchain.toml packages/sample/rust-toolchain.toml
echo 'toolchain: 1.99.0' >.github/workflows/check.yml
echo 'const PINNED_VERSION = "1.99.0";' >scripts/rust-toolchain-pins.test.ts
echo 'cargo +1.99.0 build' >packages/pdf-engine/build.sh
cp packages/pdf-engine/build.sh packages/pdf-engine/editor/build.sh
old=$(printf '%064d' 1)
digest=$(printf 'sha256:%064d' 2)
for file in scripts/build-wasm-container.sh scripts/ci-service-images.json docker/audit/Dockerfile; do
  echo "rust:1.99.0-bookworm@sha256:$old" >"$file"
done
cat >channel <<'TOML'
date = "2026-10-10"
[pkg.rust]
version = "1.100.0 (abcdef 2026-10-08)"
TOML
bash "$tool" channel 2026-10-09 "$digest"
grep -Fq '1.99.0' packages/sample/rust-toolchain.toml
if bash "$tool" channel 2026-10-10 malformed; then exit 1; fi
bash "$tool" channel 2026-10-10 "$digest"
grep -Fq 'toolchain: 1.100.0' .github/workflows/check.yml
grep -Fq 'channel = "1.100.0"' packages/sample/rust-toolchain.toml
grep -Fq 'cargo +1.100.0 build' packages/pdf-engine/editor/build.sh
grep -Fq "rust:1.100.0-bookworm@$digest" docker/audit/Dockerfile
bash "$tool" channel 2026-10-10 "$digest"
