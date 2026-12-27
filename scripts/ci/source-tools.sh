#!/usr/bin/env bash
# Install only the tools needed by this diff on the Ubuntu x86_64 runner.
# The Docker and Kotlin linters also install on the machines contributors run it on.
set -euo pipefail
bin="${RUNNER_TEMP:?}/source-tools"
mkdir -p "$bin"

download() {
  local asset="$1" digest="$2" target="$bin/${3:-download}"
  bash scripts/retry.sh curl --fail --silent --show-error --location \
    --connect-timeout 10 --max-time 90 \
    "https://github.com/$asset" --output "$target"
  echo "$digest  $target" | shasum -a 256 --check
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
  docker)
    case "$(uname -s):$(uname -m)" in
      Linux:x86_64)
        platform=linux-x86_64
        digest=f6b18723466c74b16396a3d9a7018a7822592978a7246ddb6f4e2de1357706b3
        ;;
      Linux:aarch64 | Linux:arm64)
        platform=linux-arm64
        digest=10253e832d05a2a0abeae267260d2b046517b7e6249340f55672b6eb300f6ecf
        ;;
      Darwin:arm64)
        platform=macos-arm64
        digest=bb33421eb8104943f62039656aeb8396a2fbc129a3f83f658217c54ca10c04f2
        ;;
      Darwin:x86_64)
        platform=macos-x86_64
        digest=e72f0589bdc81a19cc83e4f5ca2f8c74be812fc6c158aacc04a3b56cfe944dc4
        ;;
      *)
        echo "No pinned Hadolint for $(uname -s) $(uname -m)" >&2
        exit 1
        ;;
    esac
    download "hadolint/hadolint/releases/download/v2.17.0/hadolint-$platform" "$digest"
    install -m 755 "$bin/download" "$bin/hadolint"
    ;;
  kotlin)
    # Both at once: the retries of two large files in a row can outlast the CI step.
    download pinterest/ktlint/releases/download/2.0.0/ktlint \
      863fb449dff3d682a28eef9d00efec86e7da80228a413a11d235eda7472478e5 ktlint.download &
    ktlint_pid=$!
    download detekt/detekt/releases/download/v1.23.8/detekt-cli-1.23.8-all.jar \
      2ce2ff952e150baf28a29cda70a363b0340b3e81a55f43e51ec5edffc3d066c1 detekt.download &
    detekt_pid=$!
    status=0
    wait "$ktlint_pid" || status=1
    wait "$detekt_pid" || status=1
    if ((status)); then exit "$status"; fi
    install -m 755 "$bin/ktlint.download" "$bin/ktlint"
    mv "$bin/detekt.download" "$bin/detekt.jar"
    ;;
  *) exit 2 ;;
esac
