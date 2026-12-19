#!/usr/bin/env bash
# Run with Rust 1.100.1, wasm32-unknown-unknown, and wasm-bindgen-cli 0.2.126.
set -euo pipefail
cd "$(dirname "$0")"
font=../../apps/api/src/lib/files/pdf-signing/fonts/DejaVuSans.ttf
checksums() {
  shasum -a 256 "$font" Cargo.lock Cargo.toml build.rs build.sh standard-font.patch editor/pages.patch src/lib.rs generated/darkline*
}
if [[ ${1:-} == --check ]]; then
  checksums | diff -u generated/SHA256SUMS -
  exit 0
fi
revision=3ff199c58f0ca74cedf83c9dd8ed514bde998804 # Darkline 1.1.0
sha=48a16962eb95bf0bb88f7a2c5b9ea1ed68bc3420effa6e764ed51d2f3d1e0e7e
mkdir -p target
archive=target/darkline-$revision.tar.gz
if [[ ! -f $archive ]]; then
  curl -fsSL "https://codeload.github.com/anomalyco/darkline/tar.gz/$revision" -o "$archive.part"
  mv "$archive.part" "$archive"
fi
echo "$sha  $archive" | shasum -a 256 -c -
mkdir -p upstream
tar -xzf "$archive" -C upstream --strip-components=1 \
  "darkline-$revision/Cargo.toml" "darkline-$revision/crates/core" \
  "darkline-$revision/crates/pdf3d" "darkline-$revision/crates/ops" \
  "darkline-$revision/vendor/"{hayro-syntax,hayro-interpret,hayro-font,hayro-cmap,hayro-jpeg2000,hayro-jbig2,zune-jpeg}
cp "$font" upstream/vendor/hayro-font/assets/DejaVuSans.ttf
patch -p1 < standard-font.patch
patch -d upstream -p1 < editor/pages.patch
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
