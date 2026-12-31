#!/usr/bin/env bash
# Run with Rust 1.100.1, wasm32-unknown-unknown and wasm-bindgen-cli 0.2.130.
set -euo pipefail
cd "$(dirname "$0")"
checksums() {
  shasum -a 256 Cargo.lock Cargo.toml build.sh ../build.rs ../prepare-upstream.sh pages.patch bundle.patch signing.sh signing.patch src/reservation.rs src/signing.rs src/lib.rs src/inspection.rs src/document_content.rs src/bundle.rs generated/content* generated/editor*
}
if [[ ${1:-} == --check ]]; then
  checksums | diff -u generated/SHA256SUMS -
  exit 0
fi
bash ../prepare-upstream.sh
bash signing.sh
patch -d upstream -p1 <bundle.patch
if [[ ${1:-} == --refresh-lock ]]; then
  cargo +1.100.1 metadata --offline --format-version 1 --filter-platform wasm32-unknown-unknown >/dev/null
  exit 0
fi
sysroot=$(rustc +1.100.1 --print sysroot)
export RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$sysroot=/rustc --remap-path-prefix=$PWD=/stella/pdf-engine/editor"
# Content editing pulls in the renderer to verify native text edits. Keep
# existing assembly, signing and inspection callers on the smaller module.
generate() {
  local name=$1
  shift
  cargo +1.100.1 build --locked --release --target wasm32-unknown-unknown -j 2 "$@"
  wasm-bindgen --target web --omit-default-module-path --out-dir generated --out-name "$name" \
    target/wasm32-unknown-unknown/release/stella_pdf_edit.wasm
}
generate content --features content
generate editor

for declaration in generated/*.d.ts; do
  perl -ni -e 'print unless m{^/\* (?:eslint|tslint)-disable \*/$}' "$declaration"
done
bun fmt generated
checksums >generated/SHA256SUMS
