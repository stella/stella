#!/usr/bin/env bash
# Publishes the standalone CLI executables of one version as the GitHub release
# `cli-v<version>`, in one step: the files go into a draft, and only a draft
# that holds every file with the digest its checksums name becomes public.
#
# So a public CLI release is complete or absent. Its files never change again:
# installed clients verify them against these checksums, and a wrong file needs
# a new CLI version. A draft was never served, so a later run starts it over.
#
# GitHub's Latest belongs to the desktop release and is never moved here.
#
#   publish-cli-release.sh state OWNER/NAME TAG              published | pending
#   publish-cli-release.sh publish OWNER/NAME TAG SHA DIRECTORY
#
# `state` fails on a public release that is not complete.
set -euo pipefail

usage() {
  echo 'usage: publish-cli-release.sh state REPOSITORY TAG | publish REPOSITORY TAG SHA DIRECTORY' >&2
  exit 2
}
[[ $# -ge 3 ]] || usage
command=$1
repository=$2
tag=$3
[[ "$repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || usage
[[ "$tag" =~ ^cli-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export GH_RETRY_SCRIPT=${GH_RETRY_SCRIPT:-$script_dir/gh-retry.sh}
executables=(stella-darwin-arm64 stella-darwin-x64 stella-linux-arm64 stella-linux-x64 stella-windows-x64.exe)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

fail() {
  echo "::error::$1" >&2
  exit 1
}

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

read_release
draft=$(jq -r 'if .id == null then "absent" else (.draft | tostring) end' "$scratch/release.json")
if [[ "$draft" == false ]]; then
  is_complete || fail "$tag is public but incomplete. Its files are never replaced: publish a new CLI version."
fi

case "$command" in
  state)
    [[ $# -eq 3 ]] || usage
    if [[ "$draft" == false ]]; then echo published; else echo pending; fi
    ;;
  publish)
    [[ $# -eq 5 ]] || usage
    sha=$4
    directory=$5
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || usage
    if [[ "$draft" == false ]]; then
      echo "$tag is already public and complete"
      exit 0
    fi
    files=()
    for name in "${executables[@]}" checksums.txt; do
      [[ -f "$directory/$name" ]] || fail "$name is missing; $tag stays unpublished."
      files+=("$directory/$name")
    done
    # An existing tag decides the commit; --target only serves a missing one.
    target=$(bash "$GH_RETRY_SCRIPT" api "repos/$repository/git/matching-refs/tags/$tag" \
      --jq ".[] | select(.ref == \"refs/tags/$tag\") | .object.sha")
    [[ -z "$target" || "$target" == "$sha" ]] || fail "$tag names $target, not the released commit $sha."
    if [[ "$draft" == true ]]; then
      bash "$GH_RETRY_SCRIPT" api --method DELETE "repos/$repository/releases/$(jq -r .id "$scratch/release.json")"
    fi
    version=${tag#cli-v}
    bash "$script_dir/release-create-once.sh" "$repository" "$tag" \
      --draft --latest=false --target "$sha" --title "stella CLI $version" \
      --notes "Standalone executables of @stll/cli $version. checksums.txt lists their SHA-256 digests."
    bash "$script_dir/upload-release-assets.sh" "$repository" "$tag" "${files[@]}"
    read_release
    is_complete || fail "The draft of $tag does not hold the files of this run; it stays unpublished."
    bash "$GH_RETRY_SCRIPT" release edit "$tag" --repo "$repository" --draft=false --latest=false
    read_release
    [[ "$(jq -r .draft "$scratch/release.json")" == false ]] || fail "$tag is not public after publication."
    echo "Published $tag"
    ;;
  *) usage ;;
esac
