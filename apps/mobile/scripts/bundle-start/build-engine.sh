#!/usr/bin/env bash
# Builds the Hermes release that React Native pins, for this computer, and the
# loader that runs a bundle in it. Usage: build-engine.sh <version> <out-dir>
set -euo pipefail

version="$1"
mkdir -p "$2"
out="$(cd "$2" && pwd)"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git -c advice.detachedHead=false clone --quiet --depth 1 \
  --branch "hermes-v$version" https://github.com/facebook/hermes.git "$work/hermes"
if ! cmake -S "$work/hermes" -B "$work/build" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release -DHERMES_ENABLE_TEST_SUITE=OFF \
  -DHERMES_ENABLE_DEBUGGER=OFF \
  -DHERMES_UNICODE_LITE="${HERMES_UNICODE_LITE:-OFF}" >"$work/configure.log"; then
  cat "$work/configure.log"
  exit 1
fi
cmake --build "$work/build" --target hermesvm

# The engine and its interface library, wherever this platform puts them.
find "$work/build" \( -name 'libhermesvm.*' -o -name 'libjsi.*' \) \
  \( -type f -o -type l \) -exec cp -P {} "$out/" \;
"${CXX:-c++}" -std=c++20 -O1 \
  -I"$work/hermes/API" -I"$work/hermes/API/jsi" -I"$work/hermes/public" \
  "$here/load.cpp" -L"$out" -lhermesvm -ljsi -Wl,-rpath,"$out" \
  -o "$out/load-bundle"
