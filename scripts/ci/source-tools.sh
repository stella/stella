#!/usr/bin/env bash
# Install only the tools needed by this diff on the Ubuntu x86_64 runner.
set -euo pipefail
bin="${RUNNER_TEMP:?}/source-tools"
mkdir -p "$bin"

download() {
  local asset="$1" digest="$2"
  bash scripts/retry.sh curl --fail --silent --show-error --location --max-time 90 \
    "https://github.com/$asset" --output "$bin/download"
  echo "$digest  $bin/download" | sha256sum --check
}

case "$1" in
  shell)
    download koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.x86_64.tar.gz \
      11b3672390576d2dc9d7172d52d51a90f917100b07e0f840a1a96bcc6bc9294e
    tar -xzf "$bin/download" --strip-components=1 -C "$bin" shellcheck-v0.12.0/shellcheck
    download mvdan/sh/releases/download/v3.15.0/shfmt_v3.15.0_linux_amd64 \
      f2492d84c0608cccadabf7b1f94f0b669352f17c5d19ecac5f1418b6835f5e41
    install -m 755 "$bin/download" "$bin/shfmt"
    ;;
  swift)
    download realm/SwiftLint/releases/download/0.65.1/swiftlint_linux_amd64.zip \
      caeed6f4a679c35539ffaf124f6c4ab4a8416917f7d8796279dc52b74026059d
    unzip -p "$bin/download" swiftlint-static >"$bin/swiftlint"
    download nicklockwood/SwiftFormat/releases/download/0.64.8/swiftformat_linux.zip \
      948ceac1e546861725c884027d67af936ceeea0e28ef52d269893e625559ce32
    unzip -p "$bin/download" swiftformat_linux >"$bin/swiftformat"
    chmod +x "$bin/swiftlint" "$bin/swiftformat"
    ;;
  sql)
    python3 -m venv "$bin/sql"
    bash scripts/retry.sh "$bin/sql/bin/python" -m pip install --disable-pip-version-check \
      --require-hashes --only-binary=:all: -r tools/sql/requirements.txt
    ln -sf "$bin/sql/bin/sqlfluff" "$bin/sqlfluff"
    ;;
  *) exit 2 ;;
esac
