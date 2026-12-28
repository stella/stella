#!/usr/bin/env bash
# Installs the agent CLIs apps/desktop/src-tauri/harness/pins.json pins, for
# the agent engine's tests against a real CLI on a Linux CI runner: Codex, as
# the static binary of its GitHub release, and Claude Code, from the Linux
# package of the pinned Agent SDK on npm. The download URLs and digests come
# from ci-clis.gen.json beside the pins, which
# scripts/generate-harness-releases.ts writes from upstream metadata; a table
# for other versions than the pinned ones fails the install.
#
# Usage: bash scripts/ci-harness-clis.sh <directory>
#
# The binaries land in <directory>/codex-<version>/codex and
# <directory>/claude-code-<version>/claude-code-<version>, and both folders go
# on GITHUB_PATH; STELLA_REAL_HARNESS_CLIS on GITHUB_ENV names what is
# installed. The agent engine's tests read it to require the CLIs, and Turbo
# hashes it into their cache key. Codex runs here only for its version, with
# an emptied environment. Claude Code does not run here: its name carries the
# version, so no other installed `claude` stands in for it, and the test that
# starts it cuts off its network first. Nothing here signs in or reaches a
# model provider.
set -euo pipefail

if (($# != 1)); then
  echo 'usage: ci-harness-clis.sh <directory>' >&2
  exit 2
fi
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
harness="$root/apps/desktop/src-tauri/harness"
table="$harness/ci-clis.gen.json"

version=$(jq -r '.codex // empty' "$harness/pins.json")
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
  echo "pins.json names no Codex version" >&2
  exit 1
fi
table_version=$(jq -r '.codex.version // empty' "$table")
if [[ "$table_version" != "$version" ]]; then
  echo "ci-clis.gen.json is for Codex '$table_version', not the pinned $version; run bun scripts/generate-harness-releases.ts --write" >&2
  exit 1
fi
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64) platform=linux-arm64 ;;
  *)
    echo "No agent CLI is installed for $(uname -s)-$(uname -m)" >&2
    exit 1
    ;;
esac
url=$(jq -r --arg p "$platform" '.codex.assets[$p].url // empty' "$table")
sha256=$(jq -r --arg p "$platform" '.codex.assets[$p].sha256 // empty' "$table")
if [[ "$url" != https://github.com/openai/codex/releases/download/* || ! "$sha256" =~ ^[0-9a-f]{64}$ ]]; then
  echo "ci-clis.gen.json has no Codex binary for $platform" >&2
  exit 1
fi

# The pin is the SDK's version, and the package at that version is the CLI.
sdk_version=$(jq -r '.claudeAgentSdk // empty' "$harness/pins.json")
claude_version=$(jq -r '."claude-code".version // empty' "$table")
claude_url=$(jq -r --arg p "$platform" '."claude-code".assets[$p].url // empty' "$table")
claude_sha512=$(jq -r --arg p "$platform" '."claude-code".assets[$p].sha512 // empty' "$table")
claude_package="claude-agent-sdk-$platform"
if [[ "$claude_url" != "https://registry.npmjs.org/@anthropic-ai/$claude_package/-/$claude_package-$sdk_version.tgz" || ! "$claude_sha512" =~ ^[0-9a-f]{128}$ || ! "$claude_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "ci-clis.gen.json has no Claude Code of the pinned Agent SDK $sdk_version for $platform; run bun scripts/generate-harness-releases.ts --write" >&2
  exit 1
fi

folder="$1/codex-$version"
claude_name="claude-code-$claude_version"
download=$(mktemp -d)
trap 'rm -rf "$download"' EXIT
# Both at once, so that every attempt of both fits the step's 5 minutes:
# 3 attempts of at most 60 s, 15 s and 45 s apart, take 240 s, which leaves a
# minute for the sandbox helper and for unpacking.
fetch() {
  bash "$root/scripts/retry.sh" curl -fsSL --max-time 60 -o "$download/$1" "$2"
}
fetch codex.zst "$url" &
codex_fetch=$!
fetch claude-code.tgz "$claude_url"
wait "$codex_fetch"

echo "$sha256  $download/codex.zst" | sha256sum --check --quiet -
mkdir -p "$folder"
zstd -d -q -f "$download/codex.zst" -o "$folder/codex"
chmod 755 "$folder/codex"
installed=$(env -i HOME="$download" PATH=/usr/bin:/bin "$folder/codex" --version)
if [[ "$installed" != "codex-cli $version" ]]; then
  echo "The unpacked binary reports '$installed', not Codex $version" >&2
  exit 1
fi
echo "Codex $version installed for $platform"

echo "$claude_sha512  $download/claude-code.tgz" | sha512sum --check --quiet -
mkdir -p "$1/$claude_name"
tar -xzOf "$download/claude-code.tgz" package/claude > "$1/$claude_name/$claude_name"
chmod 755 "$1/$claude_name/$claude_name"
echo "Claude Code $claude_version installed for $platform"

if [[ -n "${GITHUB_PATH:-}" && -n "${GITHUB_ENV:-}" ]]; then
  printf '%s\n' "$folder" "$1/$claude_name" >> "$GITHUB_PATH"
  echo "STELLA_REAL_HARNESS_CLIS=codex@$version claude-code@$claude_version" >> "$GITHUB_ENV"
fi
