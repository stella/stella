#!/usr/bin/env bash
set -euo pipefail

# Registry copies retain every platform in upstream manifest lists.
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
output=${1:?Usage: ci-mirror-service-images.sh <output-directory> [inventory.json]}
inventory=${2:-}
mkdir -p "$output"
# Validate before publishing anything; avoid process substitution hiding failure.
# An explicit inventory is a branch's pin list, mirrored before it merges.
bun "$repo/scripts/ci-service-images.ts" --list ${inventory:+"$inventory"} > "$output/sources.tsv"

# Compressed bytes of every platform image, attestations included.
image_bytes() {
  local reference=$1 manifest repository child total=0 size
  manifest=$(crane manifest "$reference")
  if jq -e 'has("manifests")' >/dev/null <<< "$manifest"; then
    repository=${reference%@*}
    repository=${repository%:*}
    for child in $(jq -r '.manifests[].digest' <<< "$manifest"); do
      size=$(crane manifest "$repository@$child" | jq '[.config.size // 0, (.layers // [])[].size] | add')
      [[ "$size" =~ ^[0-9]+$ ]] || return 1
      total=$((total + size))
    done
  else
    total=$(jq '[.config.size // 0, (.layers // [])[].size] | add' <<< "$manifest")
  fi
  printf '%s\n' "$total"
}

if [[ -n "$inventory" ]]; then
  # An unreviewed pin list is bounded in size before anything is copied.
  max_bytes=${CI_MIRROR_MAX_NEW_BYTES:-17179869184}
  total=0
  while IFS=$'\t' read -r source _; do
    size=$(image_bytes "$source")
    if [[ ! "$size" =~ ^[0-9]+$ ]]; then
      printf 'Cannot measure %s\n' "$source" >&2
      exit 1
    fi
    total=$((total + size))
  done < "$output/sources.tsv"
  if ((total > max_bytes)); then
    printf '::error title=ci-mirror-refused::The new images total %s bytes; at most %s are mirrored before review\n' "$total" "$max_bytes" >&2
    exit 1
  fi
fi

printf 'source\treference\n' > "$output/digests.tsv"
while IFS=$'\t' read -r source name; do
  tagged=${source%@*}
  tag=${tagged##*:}
  if [[ -n "$inventory" ]]; then
    # Unreviewed copies get a tag derived from their digest, so they never
    # move a tag another pin or a reader uses.
    digest=${source##*@}
    tag=${digest/:/-}
  fi
  target="ghcr.io/stella/ci-mirror/$name:$tag"
  source_digest=$(crane digest "$source")
  if [[ ! "$source_digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
    printf 'Invalid source digest for %s: %s\n' "$source" "$source_digest" >&2
    exit 1
  fi
  if [[ "$source_digest" != "${source##*@}" ]]; then
    printf 'Source digest differs from inventory for %s\n' "$source" >&2
    exit 1
  fi
  # Resolve the pinned human tag once, then copy that immutable manifest.
  crane copy --jobs 2 "$source" "$target"
  digest=$(crane digest "$target")
  if [[ "$digest" != "$source_digest" ]]; then
    printf 'Target digest differs from source for %s\n' "$target" >&2
    exit 1
  fi
  printf '%s\t%s\n' "$source" "${target%:*}@$digest" >> "$output/digests.tsv"
done < "$output/sources.tsv"
{
  printf '### CI service image digests\n\n'
  printf '| Upstream tag | GHCR reference |\n| --- | --- |\n'
  while IFS=$'\t' read -r source reference; do
    [[ "$source" == source ]] && continue
    printf '| `%s` | `%s` |\n' "$source" "$reference"
  done < "$output/digests.tsv"
} >> "${GITHUB_STEP_SUMMARY:?GITHUB_STEP_SUMMARY is required}"
