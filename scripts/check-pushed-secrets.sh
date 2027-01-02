#!/usr/bin/env bash
# Scan the commits a push would publish for secrets. Runs from the pre-push
# hook, which hands every ref update on stdin as
# `<local-ref> <local-oid> <remote-ref> <remote-oid>`; each pushed ref is
# scanned from what the remote already has to what it would receive, so an
# explicit refspec (`git push origin other:other`) is covered, not only HEAD.
# Commits on a remote-tracking ref are already published, so a branch that
# merged main scans its own commits, not main's. Merges are read with
# `--remerge-diff`: a plain `git log -p` prints no patch for a merge, which
# would leave anything added while resolving it unscanned. If replay fails,
# scan against the published parent closest to the merge, or the first parent
# when none is published.
# Everything else is validated in CI.
set -euo pipefail

# scripts/secret-scan.ts provisions the pinned scanner (official archive,
# repository-pinned SHA-256, per-user cache) and refuses a scan that did not
# read every added byte.
if ! command -v bun >/dev/null 2>&1; then
  echo "error: Bun is required for pre-push secret scanning." >&2
  exit 1
fi
scan_script="$(dirname -- "${BASH_SOURCE[0]}")/secret-scan.ts"

# It would override the patch options below.
unset GIT_DIFF_OPTS

zero_oid="0000000000000000000000000000000000000000"
ranges=()
records=0

if [[ ! -t 0 ]]; then
  while read -r local_ref local_oid remote_ref remote_oid; do
    [[ -z "${local_ref:-}" ]] && continue
    records=$((records + 1))
    # Deleting a remote ref publishes no commits.
    [[ "${local_oid}" == "${zero_oid}" ]] && continue
    if [[ "${remote_oid}" == "${zero_oid}" ]] ||
      ! git cat-file -e "${remote_oid}^{commit}" 2>/dev/null; then
      # New remote ref, or a remote tip this clone has not fetched (its
      # range cannot be resolved): everything not
      # already on any remote-tracking ref.
      ranges+=("${local_oid} --not --remotes")
    else
      ranges+=("${remote_oid}..${local_oid} --not --remotes")
    fi
  done
fi

if [[ ${records} -gt 0 && ${#ranges[@]} -eq 0 ]]; then
  echo "secrets: the push publishes no commits; nothing to scan." >&2
  exit 0
fi

# Run by hand (no hook records): scan the current branch against origin/main.
if [[ ${#ranges[@]} -eq 0 ]]; then
  if base="$(git merge-base origin/main HEAD 2>/dev/null)"; then
    ranges+=("${base}..HEAD")
  else
    ranges+=("HEAD")
  fi
fi

# Every range must resolve before any scan runs.
for range in "${ranges[@]}"; do
  read -r -a revisions <<<"${range}"
  if ! git rev-list "${revisions[@]}" >/dev/null 2>&1; then
    echo "error: cannot resolve pushed commit range ${range}; secret scanning refused." >&2
    exit 1
  fi
done

# Git before 2.36 rejects --remerge-diff, which reads what a merge adds.
if ! git log --remerge-diff -n 0 HEAD >/dev/null 2>&1; then
  echo "error: git log --remerge-diff is unsupported (Git 2.36+ required); secret scanning refused." >&2
  exit 1
fi

patch="$(mktemp)"
patch_errors="$(mktemp)"
trap 'rm -f "${patch}" "${patch_errors}"' EXIT

# PATCH_OPTIONS of scripts/secret-scan.ts; its test compares the two.
patch_options=(-p -U0 --inter-hunk-context=0 --no-ext-diff --no-textconv --no-color
  --src-prefix=a/ --dst-prefix=b/)

# Writes a merge's patch to ${patch}. Git can exit 0 and still miss a blob the
# replay needs (a partial clone whose lazy fetch fails), so anything it reports
# counts as a failure.
read_merge_patch() {
  git "$@" >"${patch}" 2>"${patch_errors}" && [[ ! -s "${patch_errors}" ]]
}

scan_patch() {
  bun "${scan_script}" <"${patch}" || exit 1
}

for range in "${ranges[@]}"; do
  read -r -a revisions <<<"${range}"
  if ! git log "${patch_options[@]}" --format= --no-merges "${revisions[@]}" >"${patch}"; then
    echo "error: cannot read the patches of pushed commit range ${range}; secret scanning refused." >&2
    exit 1
  fi
  scan_patch

  # A merge's remerge-diff is what it adds beyond Git's automatic merge: a
  # conflict resolution or any other edit made while merging. When Git cannot
  # replay the merge, it falls back to a diff against a published parent (first
  # parent if none is published).
  merges="$(git rev-list --merges "${revisions[@]}")"
  while read -r merge; do
    [[ -n "${merge}" ]] || continue
    parents="$(git show -s --format=%P "${merge}")"
    read -r -a parent_oids <<<"${parents}"
    # Git replays only two-parent merges and prints nothing for the others.
    if ((${#parent_oids[@]} > 2)) ||
      ! read_merge_patch show "${patch_options[@]}" --format= --remerge-diff "${merge}"; then
      # Any published parent is sound: whatever it lacks is scanned. Merging
      # main into an already pushed branch publishes both parents, and the
      # first parent's diff would rescan all of main, so take the published
      # parent closest to the merge. A parent whose diff cannot be read is
      # skipped; with no usable published parent, the first parent is used.
      fallback_parent="${parent_oids[0]}"
      fallback_size=""
      for parent in "${parent_oids[@]}"; do
        published_refs="$(git for-each-ref --contains="${parent}" --format='%(refname)' refs/remotes/)"
        [[ -n "${published_refs}" ]] || continue
        size="$(git diff --numstat "${parent}" "${merge}" 2>/dev/null | awk '{ n += $1 + $2 } END { print n + 0 }')" || continue
        if [[ -z "${fallback_size}" ]] || ((size < fallback_size)); then
          fallback_parent="${parent}"
          fallback_size="${size}"
        fi
      done
      echo "secrets: cannot replay merge ${merge}; scanning its diff against parent ${fallback_parent}." >&2
      if ! read_merge_patch diff "${patch_options[@]}" "${fallback_parent}" "${merge}"; then
        echo "error: cannot read the fallback patch; secret scanning refused." >&2
        exit 1
      fi
    fi
    scan_patch
  done <<<"${merges}"
done
