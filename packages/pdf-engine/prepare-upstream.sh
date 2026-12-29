#!/usr/bin/env bash
# Each binding extracts its own source tree from the same verified archive.
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
revision=6a1ba8b216fce3babd94a8104ce1883ca54cb10b # Darkline 1.8.4
sha=2bb4aa1d429c12011e3eaa047e1915d3fd03416e07061294f4d609e9f743423c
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
  "darkline-$revision/vendor/"{hayro-syntax,hayro-interpret,hayro-font,hayro-cmap,hayro-jpeg2000,hayro-jbig2,zune-jpeg,vello_common,vello_cpu}
patch -d upstream -p1 < "$root/editor/pages.patch"
