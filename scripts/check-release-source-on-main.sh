#!/usr/bin/env bash
# Accepts a release source commit only when protected main carries it:
#   (1) the commit is an ancestor of origin/main; or
#   (2) a release ref vX.Y.Z is given, and exactly one pull request merged
#       into main from that release's branch in this repository
#       (scripts/release-branch.sh names it) carries the commit: its head is
#       the commit or descends from it, and its merge commit is an ancestor of
#       origin/main. Release branches are squash-merged, so their head is not
#       on main itself.
# Anything else, including a failed GitHub API read, refuses.
#
# Usage: check-release-source-on-main.sh <sha> [<release-ref vX.Y.Z>]
# Run inside a repository where origin/main and the commit are fetched.
# Requires GH_RETRY_SCRIPT (scripts/gh-retry.sh) and GITHUB_REPOSITORY.
set -euo pipefail

sha=${1:-}
release_ref=${2:-}
# The release pull request is open, or it merged after origin/main was fetched:
# the source is not refused, it is not on this main yet. Every other outcome
# but success exits 1.
NOT_ON_MAIN_YET=3
refuse() {
  echo "::error::$1" >&2
  exit 1
}

main='origin/main'
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || refuse 'Release source must be a full lowercase commit SHA.'
git rev-parse --verify --quiet "refs/remotes/${main}" >/dev/null \
  || refuse "${main} is not fetched."

if git merge-base --is-ancestor "$sha" "refs/remotes/${main}" 2>/dev/null; then
  exit 0
fi

[[ -n "$release_ref" ]] \
  || refuse "Release source ${sha} is not reachable from protected main."
[[ "$release_ref" =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]] \
  || refuse "Release ref '${release_ref}' is not a stable vX.Y.Z release."
version=${BASH_REMATCH[1]}
# shellcheck source=scripts/release-branch.sh
source "$(dirname "${BASH_SOURCE[0]}")/release-branch.sh"
branch=$(release_branch "$version") \
  || refuse "Could not name the release branch for ${release_ref}."
[[ -n "${GH_RETRY_SCRIPT:-}" ]] || refuse 'GH_RETRY_SCRIPT must name the GitHub API retry wrapper.'
[[ -n "${GITHUB_REPOSITORY:-}" ]] || refuse 'GITHUB_REPOSITORY is not set.'

pulls=$(bash "$GH_RETRY_SCRIPT" api "repos/${GITHUB_REPOSITORY}/commits/${sha}/pulls") \
  || refuse "Could not list the pull requests of release source ${sha}."

release_pull=$(jq -er --arg repo "$GITHUB_REPOSITORY" --arg branch "$branch" '
  if type == "array" and length == 1
    and (.[0].merged_at | type) == "string"
    and .[0].base.ref == "main"
    and .[0].base.repo.full_name == $repo
    and .[0].head.ref == $branch
    and .[0].head.repo.full_name == $repo
  then "\(.[0].merge_commit_sha | strings) \(.[0].head.sha | strings)"
  else empty
  end' <<< "$pulls" 2>/dev/null) || release_pull=''
if [[ -z "$release_pull" ]] && jq -e --arg repo "$GITHUB_REPOSITORY" --arg branch "$branch" '
  type == "array" and length == 1
    and .[0].state == "open"
    and .[0].merged_at == null
    and .[0].base.ref == "main"
    and .[0].base.repo.full_name == $repo
    and .[0].head.ref == $branch
    and .[0].head.repo.full_name == $repo
  ' <<< "$pulls" >/dev/null 2>&1; then
  echo "::notice::Release source ${sha} waits for the open pull request of ${branch}."
  exit "$NOT_ON_MAIN_YET"
fi
merge_commit=${release_pull%% *}
pull_head=${release_pull#* }

carried="Release source ${sha} is not carried by protected main through ${branch}."
[[ "$merge_commit" =~ ^[0-9a-f]{40}$ && "$pull_head" =~ ^[0-9a-f]{40}$ ]] \
  || refuse "$carried"
if ! git merge-base --is-ancestor "$merge_commit" "refs/remotes/${main}" 2>/dev/null; then
  echo "::notice::The fetched ${main} does not have the merge of ${branch} yet."
  exit "$NOT_ON_MAIN_YET"
fi
if [[ "$pull_head" == "$sha" ]]; then
  exit 0
fi

# The release branch can move after its release commit (a merge of main, a
# refreshed manifest), so the merged head may be a descendant. Branch rules
# forbid force pushes on release/v*, and the pull request carried every later
# commit into main, so the release commit stays covered by that merge.
status=$(bash "$GH_RETRY_SCRIPT" api "repos/${GITHUB_REPOSITORY}/compare/${sha}...${pull_head}" --jq .status) \
  || refuse "Could not compare release source ${sha} with the merged head ${pull_head}."
[[ "$status" == "ahead" ]] || refuse "$carried"
