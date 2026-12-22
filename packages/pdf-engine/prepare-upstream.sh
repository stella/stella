#!/usr/bin/env bash
# Each binding extracts its own source tree from the same verified archive.
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
revision=be156f0c90627089b7357d31c599dba8fcf87c0b # Darkline 1.4.0
sha=5fda22b4b29fa5c7ab25e96d211104eba420720c32d2528126f4bce1c1a07372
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
