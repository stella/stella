#!/usr/bin/env bash
set -euo pipefail

# Registry copies retain every platform in upstream manifest lists.
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
output=${1:?Usage: ci-mirror-service-images.sh <output-directory> [inventory.json]}
inventory=${2:-}
mkdir -p "$output"
# Validate before publishing anything; avoid process substitution hiding failure.
# An explicit inventory is a branch's pin list, mirrored before it is queued:
# only its new digests of names and repositories main already mirrors.
bun "$repo/scripts/ci-service-images.ts" --list ${inventory:+"$inventory"} > "$output/sources.tsv"

# Compressed bytes of every platform image, attestations included. Only a
# single image or an index of images is measured: a nested index or any
# other manifest type is refused, since its content would not be counted.
image_types='["application/vnd.oci.image.manifest.v1+json","application/vnd.docker.distribution.manifest.v2+json"]'
index_types='["application/vnd.oci.image.index.v1+json","application/vnd.docker.distribution.manifest.list.v2+json"]'
# Sizes are whole numbers below 10^15 each, so no sum here can overflow.
image_size='
  def count: type == "number" and . >= 0 and . == floor and . < 1e15;
  if (.mediaType as $type | $images | index($type)) == null then
    error("unsupported manifest type: \(.mediaType)")
  elif ((.config.size | count) and ((.layers // []) | type == "array" and length <= 512 and all(.[]; .size | count))) | not then
    error("invalid layer sizes")
  else
    [.config.size, (.layers // [])[].size] | add
  end'
index_children='
  if (.manifests | type) != "array" or (.manifests | length) == 0 or (.manifests | length) > 64 then
    error("an index must list 1 to 64 images")
  elif any(.manifests[]; (.mediaType as $type | $images | index($type)) == null or ((.digest | type) != "string") or (.digest | test("^sha256:[a-f0-9]{64}$") | not)) then
    error("an index may list only images by digest")
  else
    .manifests[].digest
  end'
image_bytes() {
  local reference=$1 manifest repository children child total=0 size
  manifest=$(crane manifest "$reference") || return 1
  if jq -e --argjson indexes "$index_types" '.mediaType as $type | $indexes | index($type) != null' >/dev/null <<< "$manifest"; then
    repository=${reference%@*}
    repository=${repository%:*}
    children=$(jq -er --argjson images "$image_types" "$index_children" <<< "$manifest") || return 1
    for child in $children; do
      size=$(crane manifest "$repository@$child" | jq -er --argjson images "$image_types" "$image_size") || return 1
      [[ "$size" =~ ^[0-9]{1,15}$ ]] || return 1
      total=$((total + size))
    done
  else
    total=$(jq -er --argjson images "$image_types" "$image_size" <<< "$manifest") || return 1
    [[ "$total" =~ ^[0-9]{1,15}$ ]] || return 1
  fi
  printf '%s\n' "$total"
}

if [[ -n "$inventory" ]]; then
  # A branch's pin list is bounded in size before anything is copied.
  max_bytes=${CI_MIRROR_MAX_NEW_BYTES:-17179869184}
  if [[ ! "$max_bytes" =~ ^[0-9]{1,15}$ ]]; then
    printf 'CI_MIRROR_MAX_NEW_BYTES must be a whole number of bytes\n' >&2
    exit 1
  fi
  total=0
  while IFS=$'\t' read -r source _; do
    if ! size=$(image_bytes "$source"); then
      printf '::error title=ci-mirror-refused::Cannot measure %s: only an image or an index of images with valid sizes is mirrored before review\n' "$source" >&2
      exit 1
    fi
    total=$((total + size))
    if ((total > max_bytes)); then
      printf '::error title=ci-mirror-refused::The new images total at least %s bytes; at most %s are mirrored before review\n' "$total" "$max_bytes" >&2
      exit 1
    fi
  done < "$output/sources.tsv"
fi

# The digest a reference names at its registry, or "absent" when the registry
# answers that it has no such manifest. Any other failure stops the run, so a
# lookup error is never taken for a free tag.
lookup_digest() {
  local reference=$1 errors digest
  errors=$(mktemp)
  if digest=$(crane digest "$reference" 2> "$errors"); then
    rm -f "$errors"
    if [[ ! "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
      printf 'Invalid digest for %s: %s\n' "$reference" "$digest" >&2
      return 1
    fi
    printf '%s\n' "$digest"
  elif grep -Eq 'MANIFEST_UNKNOWN|NAME_UNKNOWN|404 Not Found' "$errors"; then
    rm -f "$errors"
    printf 'absent\n'
  else
    printf 'Cannot resolve %s: %s\n' "$reference" "$(tail -n 1 "$errors")" >&2
    rm -f "$errors"
    return 1
  fi
}

# This script does not overwrite an existing tag while it is the mirror's
# sole writer. A digest the mirror already holds is left as it is, and any
# other digest is tagged only if its tag is free. A branch's pin list (not
# yet reviewed) is copied only where its upstream tag still names the pinned
# digest; main's reviewed list is copied by digest, as before.
printf 'source\treference\n' > "$output/digests.tsv"
while IFS=$'\t' read -r source name; do
  tagged=${source%@*}
  tag=${tagged##*:}
  pinned=${source##*@}
  repository="ghcr.io/stella/ci-mirror/$name"
  held=$(lookup_digest "$repository@$pinned")
  if [[ "$held" == "$pinned" ]]; then
    echo "$repository@$pinned is already mirrored"
    printf '%s\t%s\n' "$source" "$repository@$pinned" >> "$output/digests.tsv"
    continue
  fi
  if [[ -n "$inventory" ]]; then
    upstream=$(lookup_digest "$tagged")
    if [[ "$upstream" != "$pinned" ]]; then
      printf '::error title=ci-mirror-refused::%s names %s upstream, not the pinned %s. A branch dispatch mirrors only what an upstream tag currently names.\n' "$tagged" "$upstream" "$pinned" >&2
      exit 1
    fi
  fi
  current=$(lookup_digest "$repository:$tag")
  if [[ "$current" == absent ]]; then
    destination="$repository:$tag"
  else
    # The tag names another digest: the pinned digest is copied untagged
    # and consumers pull it by digest.
    destination="$repository@$pinned"
  fi
  crane copy --jobs 2 "$source" "$destination"
  digest=$(lookup_digest "$repository@$pinned")
  if [[ "$digest" != "$pinned" ]]; then
    printf 'Target digest differs from source for %s\n' "$destination" >&2
    exit 1
  fi
  printf '%s\t%s\n' "$source" "$repository@$digest" >> "$output/digests.tsv"
done < "$output/sources.tsv"
{
  printf '### CI service image digests\n\n'
  printf '| Upstream tag | GHCR reference |\n| --- | --- |\n'
  while IFS=$'\t' read -r source reference; do
    [[ "$source" == source ]] && continue
    printf '| `%s` | `%s` |\n' "$source" "$reference"
  done < "$output/digests.tsv"
} >> "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}"
