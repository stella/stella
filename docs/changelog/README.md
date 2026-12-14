# Manual Changelog Notes

Add one Markdown file per stable release and commit it together with the
matching `VERSION` bump. The landing site uses it to generate release-specific
link preview pages and version-only fallback images.

A stable release is either a maintenance release or shows what changed.
`bun run release:maintenance` writes a note headed `# Maintenance release`;
every other stable release note must embed at least one screenshot or video
(see the example below). `scripts/check-release-changelog.sh` refuses the
release pull request and the tag otherwise.

A version that is never tagged is not a release, so it keeps no page. When
`bun run release:maintenance` finds the current `VERSION` untagged, it folds
that version's note into the new release's note and removes the old file: the
older heading and media stay, and its package bullets come before the new
ones, linked to the new tag.

Prereleases (`vX.Y.Z-rc.N`, `vX.Y.Z-beta.N`, `vX.Y.Z-alpha.N`) stay off the
public changelog page. Their generated GitHub release notes are enough.

```text
docs/changelog/vX.Y.Z.md
```

```bash
printf "X.Y.Z\n" > VERSION
$EDITOR docs/changelog/vX.Y.Z.md
git add VERSION docs/changelog/vX.Y.Z.md
git commit -m "chore: release vX.Y.Z"
```

When the file contains manual notes, the release workflow prepends the matching
file to the generated release notes, adds a `## Changes` heading, then appends
the categorized git-cliff commit list below it. Keep the manual section short
and product-facing.

Example:

```markdown
# Table improvements

## We are shipping faster table editing, cleaner sorting, and smoother bulk actions.

![A table with the updated sorting controls](https://stll.app/media/changelog/table-sorting.png)

<video controls src="https://stll.app/media/changelog/table-editing.mp4"></video>
```

The changelog page renders `#` as the manual heading, `##` as the subheading,
Markdown images with safe `https://` URLs as responsive screenshots, and
`<video controls src="https://..."></video>` as an embedded video. Generated
commit entries keep their clickable pull request links under a collapsed
`Full release notes` section.

## Screenshots and videos

Media is served from the site itself, so notes do not depend on a third-party
host. Git holds only each file's hash: the bytes live on the downloads server
as immutable objects, and the landing build hydrates and verifies them. Any
other `https://` URL still renders, so older notes keep working.

1. Put the `.mp4` or `.png` file in `apps/landing/public/media/changelog/`
   (ignored by Git; lowercase letters, digits and hyphens in the name). Keep
   videos short and compressed.
2. Pin it. Files that are not on your machine keep their entries:

   ```bash
   bun run marketing:media:manifest
   ```

3. Publish it with an AWS session that can write to the downloads bucket. The
   first command hydrates the media already published, which the second one
   verifies before it uploads what is missing:

   ```bash
   bun run marketing:media:sync
   PRODUCT_MEDIA_S3_BUCKET="$(gh variable get DOWNLOADS_BUCKET)" bun run marketing:media:publish
   ```

4. Embed `https://stll.app/media/changelog/<file>` in the note, as in the
   example above.

Publish before opening the pull request: every landing build downloads what
the manifest names and fails on a missing object. Merge the changed
`apps/landing/product-media-manifest.json` before the release pull request,
which accepts only release data.

To replace a file, use a new name, or repeat the steps before running the
landing site: `sync`, `dev` and `build` restore the pinned bytes. To remove
one, delete its entry from the manifest together with the local file.

Stable releases (`vX.Y.Z`) generate their commit list from the previous stable
tag, so the stable release includes the changes shipped through earlier
prerelease tags for that version.
