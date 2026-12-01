#!/usr/bin/env bash
set -euo pipefail

# The Vulkan SDK the Windows x64 speech engine builds its Vulkan backend
# against: headers, the vulkan-1 import library and glslc. Only the build
# needs it; the shipped app delay-loads the loader the graphics driver
# brings.
#
#   vulkan-sdk.sh describe  -> `version=` and `dir=` lines for $GITHUB_OUTPUT
#   vulkan-sdk.sh install   -> downloads, verifies and installs it into dir
#   vulkan-sdk.sh activate  -> exports VULKAN_SDK and puts its Bin on PATH

version=1.4.357.0
sha256=81f474711e9042f4cd22b31b2f7a8870db2e428b21586fb43dd80150be97310d
dir="C:/VulkanSDK/$version"
url="https://sdk.lunarg.com/sdk/download/$version/windows/vulkansdk-windows-X64-$version.exe"

case "${1:-}" in
  describe)
    echo "version=$version"
    echo "dir=$dir"
    ;;
  install)
    installer="${RUNNER_TEMP:?}/vulkansdk-$version.exe"
    bash scripts/retry.sh curl --fail --silent --show-error --location \
      --connect-timeout 30 --max-time 300 --output "$installer" "$url"
    echo "$sha256  $installer" | sha256sum --check --strict -
    # The SDK's installer takes these from the command line instead of its
    # wizard; the default components hold everything the build reads.
    "$installer" --root "$(cygpath --windows "$dir")" --accept-licenses \
      --default-answer --confirm-command install
    test -f "$dir/Lib/vulkan-1.lib"
    test -f "$dir/Bin/glslc.exe"
    ;;
  activate)
    echo "VULKAN_SDK=$(cygpath --windows "$dir")" >> "${GITHUB_ENV:?}"
    cygpath --windows "$dir/Bin" >> "${GITHUB_PATH:?}"
    ;;
  *)
    echo "usage: vulkan-sdk.sh describe|install|activate" >&2
    exit 2
    ;;
esac
