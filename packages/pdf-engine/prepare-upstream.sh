#!/usr/bin/env bash
# Each binding extracts its own source tree from the same verified archive.
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
revision=d8f98f6c00fe891890fc667679ecc99079e8957e # Darkline 1.5.0
sha=c75d104ddd48bacca7ca404db66edfcb7faf0fa851a5ff078766859c88533b3a
mkdir -p "$root/target"
archive=$root/target/darkline-$revision.tar.gz
if [[ ! -f $archive ]]; then
  curl -fsSL --max-time 120 "https://codeload.github.com/anomalyco/darkline/tar.gz/$revision" -o "$archive.$$.part"
  mv "$archive.$$.part" "$archive"
fi
echo "$sha  $archive" | shasum -a 256 -c -
mkdir -p upstream
tar -xzf "$archive" -C upstream --strip-components=1 \
  "darkline-$revision/Cargo.toml" "darkline-$revision/crates/core" \
  "darkline-$revision/crates/pdf3d" "darkline-$revision/crates/ops" \
  "darkline-$revision/vendor/"{hayro-syntax,hayro-interpret,hayro-font,hayro-cmap,hayro-jpeg2000,hayro-jbig2,zune-jpeg}
patch -d upstream -p1 < "$root/editor/pages.patch"
