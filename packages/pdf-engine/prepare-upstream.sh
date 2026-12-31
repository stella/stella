#!/usr/bin/env bash
# Each binding extracts its own source tree from the same verified archive.
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
revision=8073eb969f7161e59b68ee158d0f17654843f142 # Darkline 1.9.17
sha=84198770c73866b2db7a4e55b73485669fbafb166c66eca7cbb11118b544811a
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
patch -d upstream -p1 <"$root/editor/pages.patch"
