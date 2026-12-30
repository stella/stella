#!/usr/bin/env bash
# Installs the Codex that stella desktop installs on Windows, for the agent
# engine's tests against it on a Windows CI runner: the same archive and digest,
# from apps/desktop/src-tauri/harness/releases.gen.json. Nothing here signs in
# or reaches a model provider, and Codex runs only for its version, with an
# emptied environment.
#
# Usage: bash scripts/ci/install-windows-codex.sh <directory>
set -euo pipefail

if (($# != 1)); then
  echo 'usage: install-windows-codex.sh <directory>' >&2
  exit 2
fi
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
table="$root/apps/desktop/src-tauri/harness/releases.gen.json"
# jq ends its lines as Windows does.
read_table() {
  jq -r "$1 // empty" "$table" | tr -d '\r'
}
version=$(read_table '.harnesses.codex.version')
asset='.harnesses.codex.assets."win32-x64"'
url=$(read_table "$asset.url")
sha256=$(read_table "$asset.digest.sha256")
executable=$(read_table "$asset.executable")
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+ || "$url" != https://github.com/openai/codex/releases/download/* || ! "$sha256" =~ ^[0-9a-f]{64}$ || -z "$executable" ]]; then
  echo "releases.gen.json has no Codex for Windows" >&2
  exit 1
fi

folder=$(cygpath -u "$1")/codex-$version
mkdir -p "$folder"
cd "$folder"
# 3 attempts of at most 90 s, 15 s and 45 s apart, fit the step's 7 minutes.
bash "$root/scripts/retry.sh" curl -fsSL --max-time 90 -o codex.tar.gz "$url"
echo "$sha256  codex.tar.gz" | sha256sum --check --quiet -
tar -xzf codex.tar.gz
rm codex.tar.gz
installed=$(env -i SystemRoot="${SYSTEMROOT:-${SystemRoot:-}}" CODEX_HOME="$(cygpath -w "$folder")" "./$executable" --version | tr -d '\r')
if [[ "$installed" != "codex-cli $version" ]]; then
  echo "The unpacked binary reports '$installed', not Codex $version" >&2
  exit 1
fi
echo "Codex $version installed for Windows"
if [[ -n "${GITHUB_PATH:-}" && -n "${GITHUB_ENV:-}" ]]; then
  cygpath -w "$folder/$(dirname "$executable")" >> "$GITHUB_PATH"
  echo "STELLA_REAL_HARNESS_CLIS=codex@$version" >> "$GITHUB_ENV"
fi
