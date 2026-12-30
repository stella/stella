#!/usr/bin/env bash
set -euo pipefail

# The tools Tauri's bundler builds the NSIS installer with. Tauri downloads
# them itself in the middle of the build, once and without a retry; it skips
# that when it finds them, by hash, in its tools directory.
#
# Versions, names and layout follow crates/tauri-bundler/src/bundle/windows/nsis
# at the pinned @tauri-apps/cli version.

nsis_version=3.13
nsis_sha256=ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8
utils_version=0.6.1
utils_sha256=83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96
releases=https://github.com/tauri-apps

# Kept with the Rust build output, so a job that restores that has them too.
dir=apps/desktop/src-tauri/target/bundler-tools

verified() { # file, sha256
  [[ -f "$1" ]] && echo "$2  $1" | sha256sum --check --strict --status -
}

fetch() { # file, sha256, url
  verified "$1" "$2" && return
  bash scripts/retry.sh curl --fail --silent --show-error --location \
    --connect-timeout 20 --max-time 90 --output "$1" "$3"
  echo "$2  $1" | sha256sum --check --strict -
}

mkdir -p "$dir"
fetch "$dir/nsis.zip" "$nsis_sha256" \
  "$releases/binary-releases/releases/download/nsis-$nsis_version/nsis-$nsis_version.zip"
fetch "$dir/utils.zip" "$utils_sha256" \
  "$releases/nsis-tauri-utils/releases/download/nsis_tauri_utils-v$utils_version/nsis_tauri_utils.zip"

# Git Bash has no unzip and its own tar reads no zip; the one Windows brings does.
unpack() { # file, folder
  "$(cygpath --unix "${SYSTEMROOT:?}")/System32/tar.exe" -xf "$1" -C "$(cygpath --mixed "$2")"
}

tools="$(cygpath --unix "${LOCALAPPDATA:?}")/tauri"
unpacked="$dir/unpacked"
rm -rf "$unpacked" "$tools/NSIS-$nsis_version" "$tools/NSIS-plugins/nsis_tauri_utils-$utils_version"
mkdir -p "$unpacked" "$tools/NSIS-plugins/nsis_tauri_utils-$utils_version"
unpack "$dir/nsis.zip" "$unpacked"
mv "$unpacked/nsis-$nsis_version" "$tools/NSIS-$nsis_version"
unpack "$dir/utils.zip" "$tools/NSIS-plugins/nsis_tauri_utils-$utils_version"
rm -rf "$unpacked"
test -f "$tools/NSIS-$nsis_version/NSIS.exe"
test -f "$tools/NSIS-plugins/nsis_tauri_utils-$utils_version/Plugins/x86-unicode/nsis_tauri_utils.dll"
