#!/usr/bin/env bash
# Run from a clean checkout. Fetch the six WebAssembly dependency graphs before offline checks.
set -euo pipefail

# The PDF crates use relative paths into the pinned, patched Darkline archive.
# Extract in each binding's own directory, just as their release builds do.
prepare_pdf() (
  cd "packages/$1"
  if [[ $1 == pdf-engine ]]; then
    bash prepare-upstream.sh
    cp ../../apps/api/src/lib/files/pdf-signing/fonts/DejaVuSans.ttf upstream/vendor/hayro-font/assets/
    patch -p1 <standard-font.patch
    patch -p1 <without-text.patch
  else
    bash ../prepare-upstream.sh
    bash signing.sh
  fi
)

prepare_pdf pdf-engine
prepare_pdf pdf-engine/editor
case ${1:-prepare} in
  prepare)
    locks=$(git ls-files 'packages/*/Cargo.lock')
    [[ -n $locks ]]
    while IFS= read -r lock; do
      cargo fetch --locked --manifest-path "${lock%/*}/Cargo.toml"
    done <<<"$locks"
    ;;
  update-pdf)
    for crate in packages/pdf-engine packages/pdf-engine/editor; do
      cargo update --manifest-path "$crate/Cargo.toml"
    done
    ;;
  *) exit 2 ;;
esac
