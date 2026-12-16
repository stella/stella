#!/usr/bin/env bash
set -euo pipefail

version=${1:?actionlint version}
checksum=${2:?archive SHA-256}
directory=${3:?installation directory}
archive="$directory/actionlint.tar.gz"
retry="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/retry.sh"
# Three transfers and both delays fit in 90s of the 120s workflow lint step.
# --output truncates, so a retried attempt never appends to a partial archive.
RETRY_DELAYS_SECONDS="5 10" bash "$retry" curl --fail --location --silent --show-error \
  --connect-timeout 10 --max-time 25 \
  "https://github.com/rhysd/actionlint/releases/download/v${version}/actionlint_${version}_linux_amd64.tar.gz" \
  --output "$archive"
echo "$checksum  $archive" | sha256sum --check
tar --extract --gzip --file "$archive" --directory "$directory" actionlint
