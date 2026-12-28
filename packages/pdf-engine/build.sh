#!/usr/bin/env bash
# Run with Rust 1.100.1, wasm32-unknown-unknown, and wasm-bindgen-cli 0.2.130.
set -euo pipefail
# File lists sort the same way on macOS and Linux.
export LC_ALL=C
cd "$(dirname "$0")"
font=../../apps/api/src/lib/files/pdf-signing/fonts/DejaVuSans.ttf
checksums() {
  shasum -a 256 "$font" Cargo.lock Cargo.toml build.rs build.sh prepare-upstream.sh standard-font.patch without-text.patch editor/pages.patch src/lib.rs generated/darkline*
}
if [[ ${1:-} == --check ]]; then
  checksums | diff -u generated/SHA256SUMS -
  exit 0
fi
bash prepare-upstream.sh
cp "$font" upstream/vendor/hayro-font/assets/DejaVuSans.ttf
patch -p1 < standard-font.patch
patch -p1 < without-text.patch
if [[ ${1:-} == --refresh-lock ]]; then
  cargo +1.100.1 metadata --offline --format-version 1 --filter-platform wasm32-unknown-unknown > /dev/null
  exit 0
fi
export RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$(rustc +1.100.1 --print sysroot)=/rustc --remap-path-prefix=$PWD=/stella/pdf-engine"
cargo +1.100.1 build --locked --release --target wasm32-unknown-unknown -j 2
wasm-bindgen --target web --omit-default-module-path --out-dir generated --out-name darkline \
  target/wasm32-unknown-unknown/release/stella_pdf.wasm

for declaration in generated/*.d.ts; do
  perl -ni -e 'print unless m{^/\* (?:eslint|tslint)-disable \*/$}' "$declaration"
done
bun fmt generated
checksums > generated/SHA256SUMS
