#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
repo=stella/stella
asset=mcp-surface.json

public_tags() {
  local attempt remaining
  for attempt in 1 2 3 4; do
    remaining=$((60 - SECONDS))
    ((remaining > 0)) || return 1
    if GIT_TERMINAL_PROMPT=0 timeout "$remaining" git ls-remote --tags --refs "https://github.com/$repo" 'v*' >"$scratch/refs"; then
      return 0
    fi
    ((attempt < 4 && SECONDS + attempt < 60)) || return 1
    sleep "$attempt"
  done
}

public_get() {
  timeout 60 curl -q --fail --silent --show-error --location --proto '=https' \
    --retry 3 --connect-timeout 10 --output "$2" "$1"
}

check_digest() {
  local actual
  actual=$(shasum -a 256 "$scratch/$asset") || return 1
  [[ "sha256:${actual%% *}" == "$1" ]]
}

# Keep the release decision and the exact bytes together. Always discover
# the tag first so a new release takes effect even during the cache hour.
cached_surface() {
  local digest
  [[ -f "$cache" ]] || return 1
  digest=$(jq -er --arg tag "$tag" --arg name "$asset" '
    select(.tag == $tag and .draft == false and .prerelease == false and .name == $name
      and .saved <= now and now - .saved < 3600) | .digest' "$cache") || return 1
  jq -ej '.body' "$cache" >"$scratch/$asset" || return 1
  check_digest "$digest"
}

save_surface() {
  local tmp
  mkdir -p "$(dirname "$cache")" || return 1
  tmp=$(mktemp "$cache.XXXXXXXX") || return 1
  if jq -n --arg tag "$tag" --arg name "$asset" --arg digest "$1" --rawfile body "$scratch/$asset" \
    '{tag:$tag, name:$name, draft:false, prerelease:false, digest:$digest, saved:now, body:$body}' >"$tmp" &&
    mv "$tmp" "$cache"; then
    return 0
  fi
  rm -f "$tmp"
  return 1
}

# Tag creation can precede publication. A negative decision lasts five
# minutes at most. Bound storage to the three slots and check the tag too.
pending_release() {
  [[ -f "$pending" ]] && jq -e --arg tag "$tag" '
    .tag == $tag and .saved <= now and now - .saved < 300' "$pending" >/dev/null
}

save_pending() {
  local tmp
  mkdir -p "$(dirname "$pending")" || return 1
  tmp=$(mktemp "$pending.XXXXXXXX") || return 1
  if jq -n --arg tag "$tag" '{tag:$tag, saved:now}' >"$tmp" && mv "$tmp" "$pending"; then
    return 0
  fi
  rm -f "$tmp"
  return 1
}

public_surface() {
  local digest http pending index=0
  public_tags || return 1
  jq -Rner '[inputs | split("\t")[1] | sub("^refs/tags/"; "") |
    select(test("^v[0-9]+[.][0-9]+[.][0-9]+$"))] |
    sort_by(ltrimstr("v") | split(".") | map(tonumber)) | reverse | .[:3][]' "$scratch/refs" >"$scratch/tags" || return 1
  while IFS= read -r tag; do
    if cached_surface; then
      echo "Using cached public MCP surface for $tag."
      return 0
    fi
    index=$((index + 1))
    pending="$cache.pending-$index"
    if pending_release; then
      continue
    fi

    # Only an actual metadata 404 or a known non-stable release allows
    # looking further back. A refused request or a missing asset does not.
    http=$(timeout 60 curl -q --silent --show-error --connect-timeout 10 \
      --write-out '%{http_code}' --output "$scratch/release.json" \
      "https://api.github.com/repos/$repo/releases/tags/$tag") || return 1
    case "$http" in
      404) ;;
      200)
        jq -e --arg tag "$tag" '.tag_name == $tag and (.draft | type) == "boolean" and (.prerelease | type) == "boolean"' "$scratch/release.json" >/dev/null || return 1
        if jq -e '.draft == false and .prerelease == false' "$scratch/release.json" >/dev/null; then
          digest=$(jq -er --arg name "$asset" '.assets[] | select(.name == $name) | .digest | select(type == "string")' "$scratch/release.json") || return 1
          public_get "https://github.com/$repo/releases/download/$tag/$asset" "$scratch/$asset" || return 1
          check_digest "$digest" || return 1
          save_surface "$digest" || echo "Could not cache public MCP surface for $tag." >&2
          return 0
        fi
        ;;
      *) return 1 ;;
    esac
    save_pending || echo "Could not cache publication status for $tag." >&2
  done <"$scratch/tags"
  return 1
}

# gh returns 4 when authentication is required. Other failures and all
# CI runs stay on the existing authenticated path.
status=0
bash scripts/gh-retry.sh api "repos/$repo/git/matching-refs/tags/v" --paginate >"$scratch/refs" 2>"$scratch/diagnostics" || status=$?
if [[ -z "${CI:-}" && "$status" == 4 ]]; then
  cache="${XDG_CACHE_HOME:-$HOME/.cache}/stella/mcp-surface.json"
  if ! public_surface; then
    echo "MCP surface comparison needs a GitHub login: cannot verify the newest public release." >&2
    exit 1
  fi
else
  cat "$scratch/diagnostics" >&2
  ((status == 0)) || exit "$status"
  # Desktop publication controls GitHub's latest pointer. Application releases
  # may already be published while that pointer still names the previous build.
  jq -sr '[.[][] | .ref | sub("^refs/tags/"; "") | select(test("^v[0-9]+[.][0-9]+[.][0-9]+$"))] | sort_by(ltrimstr("v") | split(".") | map(tonumber)) | reverse[]' <"$scratch/refs" >"$scratch/tags"
  published=false
  while IFS= read -r tag; do
    : >"$scratch/status"
    if GH_RETRY_STATUS_FILE="$scratch/status" bash scripts/gh-retry.sh api "repos/$repo/releases/tags/$tag" \
      --jq '{draft, prerelease, assets: [.assets[].name]}' >"$scratch/release.json"; then
      jq -e '(.draft | type) == "boolean" and (.prerelease | type) == "boolean" and (.assets | type) == "array"' "$scratch/release.json" >/dev/null
      if jq -e '.draft == false and .prerelease == false' "$scratch/release.json" >/dev/null; then
        published=true
        break
      fi
    elif [[ "$(cut -d ' ' -f 1 "$scratch/status")" != 404 ]]; then
      exit 1
    fi
  done <"$scratch/tags"
  if [[ "$published" != true ]]; then
    echo "No published stable application release in $repo" >&2
    exit 1
  fi
  if jq -e --arg asset "$asset" '.assets | index($asset) != null' "$scratch/release.json" >/dev/null; then
    bash scripts/gh-retry.sh release download "$tag" --repo "$repo" --pattern "$asset" --dir "$scratch"
  else
    echo "Deriving the previous MCP surface from $tag (release predates the asset)." >&2
    mkdir "$scratch/source"
    git archive "refs/tags/$tag" | tar -x -C "$scratch/source"
    bash scripts/export-release-mcp-surface.sh "$scratch/source" "$scratch/$asset"
  fi

  unset GH_TOKEN GITHUB_TOKEN
fi

bun --cwd=apps/api run generate:capability-runtime
bun --cwd=apps/api --env-file=.env.example scripts/export-mcp-surface.ts "$scratch/current.json"
echo "Comparing the current MCP surface with $tag."
bun scripts/check-mcp-surface-compat.ts "$scratch/$asset" "$scratch/current.json" "$tag"
