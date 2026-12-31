#!/usr/bin/env bash
# Publishes the standalone CLI executables of one version as the GitHub release
# `cli-v<version>`, in one step: the files go into a draft, and only a draft
# that holds every file with the digest its checksums name becomes public.
#
# So a public CLI release is complete or absent. Its files never change again:
# installed clients verify them against these checksums, and a wrong file needs
# a new CLI version. A draft was never served, so a later run starts it over.
#
# Files and npm package of one version come from the same commit. A version npm
# already serves without a release here never gets one, and a version npm lacks
# is only built from the commit its tag names.
#
# GitHub's Latest belongs to the desktop release and is never moved here.
#
#   publish-cli-release.sh state OWNER/NAME TAG SHA
#     published  the release is public and complete
#     none       npm serves the version, and it has no release: build nothing
#     pending    build the files from SHA, then publish them
#   publish-cli-release.sh publish OWNER/NAME TAG SHA DIRECTORY
#   publish-cli-release.sh check OWNER/NAME
#     the version npm names as latest has a public, complete release
#
# `state` and `publish` fail on a public release that is not complete, and when npm lacks a
# version whose tag names another commit.
set -euo pipefail

usage() {
  echo 'usage: publish-cli-release.sh check REPOSITORY | state REPOSITORY TAG SHA | publish REPOSITORY TAG SHA DIRECTORY' >&2
  exit 2
}
[[ $# -ge 2 ]] || usage
command=$1
repository=$2
[[ "$repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || usage
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export GH_RETRY_SCRIPT=${GH_RETRY_SCRIPT:-$script_dir/gh-retry.sh}
executables=(stella-darwin-arm64 stella-darwin-x64 stella-linux-arm64 stella-linux-x64 stella-windows-x64.exe)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

fail() {
  echo "::error::$1" >&2
  exit 1
}

if [[ "$command" == check ]]; then
  [[ $# -eq 2 ]] || usage
  curl --fail --silent --show-error --retry 4 --retry-all-errors --max-time 30 --output "$scratch/latest.json" \
    https://registry.npmjs.org/@stll/cli/latest || fail "npm could not be read."
  tag=cli-v$(jq -er .version "$scratch/latest.json") || fail "npm names no latest CLI version."
else
  [[ $# -ge 4 ]] || usage
  tag=$3
  sha=$4
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || usage
fi
[[ "$tag" =~ ^cli-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
version=${tag#cli-v}

# The release that carries the tag as `{}` or one object. The list holds drafts
# too; a list that cannot be read ends the script, it never reads as absent.
read_release() {
  bash "$GH_RETRY_SCRIPT" api --paginate --slurp "repos/$repository/releases?per_page=100" >"$scratch/releases.json"
  jq -e --arg tag "$tag" '
    [.[][] | select(.tag_name == $tag)] | unique_by(.id)
    | if length > 1 then error("several releases carry the tag") else (first // {}) end
  ' "$scratch/releases.json" >"$scratch/release.json" || fail "GitHub names no single release for $tag."
}

# Every executable is there, and has the digest checksums.txt names for it.
is_complete() {
  local names
  names=$(printf '%s\n' "${executables[@]}" checksums.txt | jq -Rn '[inputs] | sort')
  jq -e --argjson names "$names" \
    '([.assets[].name] | sort) == $names and all(.assets[]; .state == "uploaded")' \
    "$scratch/release.json" >/dev/null || return 1
  rm -rf "$scratch/sums"
  bash "$GH_RETRY_SCRIPT" release download "$tag" --repo "$repository" --pattern checksums.txt --dir "$scratch/sums" ||
    fail "The checksums of $tag could not be read."
  local name digest
  for name in "${executables[@]}"; do
    digest=$(jq -r --arg name "$name" '.assets[] | select(.name == $name) | .digest // ""' "$scratch/release.json")
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
    grep -Fxq -- "${digest#sha256:}  $name" "$scratch/sums/checksums.txt" || return 1
  done
}

# The commit the version tag names; empty when there is no tag.
tag_commit() {
  bash "$GH_RETRY_SCRIPT" api "repos/$repository/git/matching-refs/tags/$tag" \
    --jq ".[] | select(.ref == \"refs/tags/$tag\") | .object.sha"
}

read_release
draft=$(jq -r 'if .id == null then "absent" else (.draft | tostring) end' "$scratch/release.json")
if [[ "$draft" == false ]]; then
  is_complete || fail "$tag is public but incomplete. Its files are never replaced: publish a new CLI version."
fi

if [[ "$command" == check ]]; then
  if [[ "$draft" == false ]]; then
    echo "$tag is public and complete"
    exit 0
  fi
  # Versions from before the first CLI release have no files of their own.
  jq -e 'any(.[][]; (.draft | not) and (.tag_name | startswith("cli-v")))' "$scratch/releases.json" >/dev/null ||
    {
      echo "No CLI release exists yet"
      exit 0
    }
  fail "npm names $version as the latest CLI, but $tag is not public: installs and updates find no file."
fi

# 200 and 404 are answers; anything else leaves the version unknown.
npm_status=$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  --retry 4 --retry-all-errors --max-time 30 "https://registry.npmjs.org/@stll/cli/$version") || fail "npm could not be read."
case "$npm_status:$draft" in
  200:false | 404:false) state=published ;;
  200:*) state=none ;;
  404:*) state=pending ;;
  *) fail "npm answered HTTP $npm_status for @stll/cli $version." ;;
esac
if [[ "$npm_status" == 404 ]]; then
  target=$(tag_commit)
  [[ -z "$target" || "$target" == "$sha" ]] ||
    fail "$tag names $target, not the released commit $sha: publish a new CLI version."
fi

case "$command" in
  state)
    [[ $# -eq 4 ]] || usage
    echo "$state"
    ;;
  publish)
    [[ $# -eq 5 ]] || usage
    directory=$5
    if [[ "$state" != pending ]]; then
      echo "$tag needs no publication: $state"
      exit 0
    fi
    files=()
    for name in "${executables[@]}" checksums.txt; do
      [[ -f "$directory/$name" ]] || fail "$name is missing; $tag stays unpublished."
      files+=("$directory/$name")
    done
    if [[ "$draft" == true ]]; then
      bash "$GH_RETRY_SCRIPT" api --method DELETE "repos/$repository/releases/$(jq -r .id "$scratch/release.json")"
    fi
    # GitHub lets a job token name a commit only while its workflow files are
    # those of the default branch. An existing tag already names the commit.
    source=(--verify-tag)
    [[ -n "$target" ]] || source=(--target "$sha")
    bash "$script_dir/release-create-once.sh" "$repository" "$tag" \
      --draft --latest=false "${source[@]}" --title "stella CLI $version" \
      --notes "Standalone executables of @stll/cli $version. checksums.txt lists their SHA-256 digests."
    bash "$script_dir/upload-release-assets.sh" "$repository" "$tag" "${files[@]}"
    read_release
    is_complete || fail "The draft of $tag does not hold the files of this run; it stays unpublished."
    bash "$GH_RETRY_SCRIPT" release edit "$tag" --repo "$repository" --draft=false --latest=false
    read_release
    [[ "$(jq -r .draft "$scratch/release.json")" == false ]] || fail "$tag is not public after publication."
    # A tag that publication creates can take a moment to be listed.
    for delay in 0 2 5 10; do
      sleep "$delay"
      target=$(tag_commit)
      [[ -z "$target" ]] || break
    done
    [[ "$target" == "$sha" ]] || fail "$tag is public but names ${target:-no commit}, not the released commit $sha."
    echo "Published $tag"
    ;;
  *) usage ;;
esac
