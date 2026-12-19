#!/usr/bin/env bash
set -euo pipefail

base_ref=""
version=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base)
      base_ref="${2:-}"
      shift 2
      ;;
    --version)
      version="${2:-}"
      shift 2
      ;;
    *)
      echo "::error::Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

# Enforce that changelog media embeds actually render on the landing changelog
# and stay accessible. The client renderer only recognizes `<video ... src>`
# and markdown-image syntax, so a raw user-attachments URL falls through to
# inert paragraph text; and a `<video>` without `controls` gives readers no way
# to play, pause, or scrub the demo. This runs on every changelog file (not
# just the release being cut) so a regression fails the PR check and the release
# tag gate rather than shipping a broken or inaccessible embed.
validate_changelog_media() {
  local had_error=0
  local file line_no line
  for file in docs/changelog/v*.md; do
    [[ -e "$file" ]] || continue
    line_no=0
    while IFS= read -r line || [[ -n "$line" ]]; do
      line_no=$((line_no + 1))
      if [[ "$line" == *"<video"* && "$line" != *"controls"* ]]; then
        echo "::error file=$file,line=$line_no::<video> embed is missing the 'controls' attribute; use <video controls src=\"...\"></video> so readers can play the demo." >&2
        had_error=1
      fi
      if [[ "$line" == *"github.com/user-attachments/"* && "$line" != *"<video"* && "$line" != *"!["* ]]; then
        echo "::error file=$file,line=$line_no::raw user-attachments URL renders as plain text; wrap it as <video controls src=\"...\"></video> (video) or ![alt](url) (image)." >&2
        had_error=1
      fi
    done < "$file"
  done
  if [[ "$had_error" -ne 0 ]]; then
    echo "::error::Changelog media validation failed; see annotations above." >&2
    exit 1
  fi
}

validate_changelog_media

if [[ -z "$version" ]]; then
  if [[ ! -f VERSION ]]; then
    echo "::error::VERSION file is missing" >&2
    exit 1
  fi
  version="$(tr -d '[:space:]' < VERSION)"
fi

if [[ -n "$base_ref" ]]; then
  # A base without the file is a changed version; a base that cannot be read
  # stops the check.
  base_file="$(git ls-tree --name-only "$base_ref" -- VERSION)"
  previous_version=""
  if [[ -n "$base_file" ]]; then
    previous_version="$(git show "$base_ref:VERSION" | tr -d '[:space:]')"
  fi
  if [[ "$previous_version" == "$version" ]]; then
    echo "VERSION unchanged ($version); changelog release file not required."
    exit 0
  fi
fi

if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(rc|beta|alpha)\.[0-9]+)?$ ]]; then
  echo "::error::VERSION must look like 1.2.3, 1.2.3-rc.1, 1.2.3-beta.1, or 1.2.3-alpha.1; got '$version'" >&2
  exit 1
fi

if [[ "$version" == *-* ]]; then
  echo "VERSION $version is a prerelease; public changelog preview file not required."
  exit 0
fi

changelog_file="docs/changelog/v${version}.md"
if [[ ! -f "$changelog_file" ]]; then
  cat >&2 <<EOF
::error file=VERSION::VERSION was bumped to $version, but $changelog_file is missing.
Add a note with a screenshot or video, or cut a release without user-facing change with \`bun run release:maintenance\`. The landing site uses the file to generate release-specific link preview pages and version-only fallback images.
EOF
  exit 1
fi

# A release that ships user-facing change shows it. `bun run
# release:maintenance` writes this heading; every other stable release must
# embed an image or a video in a form the landing changelog renders (see
# apps/landing/src/lib/changelog-markdown.ts).
maintenance_heading="# Maintenance release"
first_line="$(head -n 1 "$changelog_file" | tr -d '\r' | sed -E 's/[[:space:]]+$//')"
if [[ "$first_line" == "$maintenance_heading" ]]; then
  echo "Found $changelog_file for maintenance release $version."
  exit 0
fi

# Mirrors the renderer's patterns: a whole-line image, or a whole-line video
# with a single- or double-quoted src (validate_changelog_media above already
# requires `controls` on every video).
image_pattern='^[[:space:]]*!\[[^]]*\]\(https://[^)[:space:]]+\)[[:space:]]*$'
video_pattern="^[[:space:]]*<video[[:space:]][^>]*src=[\"']https://[^\"']+[\"'][^>]*></video>[[:space:]]*$"
media_pattern="$image_pattern|$video_pattern"
if ! grep -Eq "$media_pattern" "$changelog_file"; then
  cat >&2 <<EOF
::error file=$changelog_file::$version is not a maintenance release, so $changelog_file must embed a screenshot (![alt](https://...)) or a video (<video controls src="https://..."></video>). A release without user-facing change is cut with \`bun run release:maintenance\`.
EOF
  exit 1
fi

echo "Found $changelog_file with media for VERSION $version."
