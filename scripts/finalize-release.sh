#!/usr/bin/env bash
# Finalization writes only pointers after exact-commit proof succeeds.
set -euo pipefail
repo="${1:?repository is required}"
sha="${2:?candidate SHA is required}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
gh_retry_script="${GH_RETRY_SCRIPT:-$script_dir/gh-retry.sh}"
version=$(git show "$sha:VERSION" | tr -d '[:space:]')
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 2
final="v$version"
rc=""
# Read before the loop: a failed listing must not pass for a commit without a
# candidate.
tags=$(git tag --list "v$version-rc.*" --sort=-v:refname)
while IFS= read -r tag; do
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-rc\.[1-9][0-9]*$ ]] || continue
  tag_commit=$(git rev-parse "$tag^{commit}")
  if [[ "$tag_commit" == "$sha" ]]; then rc="$tag"; break; fi
done <<< "$tags"
[[ -n "$rc" ]] || { echo "No RC receipt on $sha" >&2; exit 0; }
# A final tag is written once; release-finalize-eligibility.sh refuses new runs
# after it exists. One already on this candidate is a finalization that stopped
# before publishing (a rerun of the failed job resumes it): the tag stays as
# pushed and only the publication below runs.
rc_sha=$(git rev-parse "$rc^{commit}")
[[ "$rc_sha" == "$sha" ]] || exit 1
if git show-ref --verify --quiet "refs/tags/$final"; then
  final_commit=$(git rev-parse "$final^{commit}")
  if [[ "$final_commit" != "$sha" ]]; then
    echo "Final tag $final already exists" >&2
    exit 1
  fi
  echo "Final tag $final already targets $sha; resuming publication." >&2
else
  # Each proof workflow re-enters here when it completes, so while another
  # proof of this candidate is still queued or running, its own completion
  # finalizes: this one writes nothing and leaves a notice.
  for workflow in deploy-staging.yml main-heavy.yml main-pr-depth.yml; do
    running=$(GH_TOKEN="${RELEASE_HEALTH_TOKEN:-${GH_TOKEN:-}}" bash "$gh_retry_script" api \
      "repos/$repo/actions/workflows/$workflow/runs?event=workflow_dispatch&branch=main&per_page=50" \
      | jq -r --arg sha "$sha" '[.workflow_runs[] | select(.status != "completed" and (.display_title | endswith(" " + $sha)))] | length')
    if [[ "$running" != 0 ]]; then
      echo "::notice::Final tag $final waits for the running $workflow proof of $sha" >&2
      exit 0
    fi
  done
  GH_TOKEN="${RELEASE_HEALTH_TOKEN:-${GH_TOKEN:-}}" bash "$script_dir/check-release-main-health.sh" "$repo" "$sha" "$sha"
  # The final tag starts the production promote, so a proven candidate waits
  # for the production gate: the newest release/prod-gate status on this exact
  # commit, set by a person, must be success. Setting it re-runs this
  # finalization (release-tag.yml `status` trigger); until then nothing is
  # written.
  gate=$(GH_TOKEN="${RELEASE_HEALTH_TOKEN:-${GH_TOKEN:-}}" bash "$gh_retry_script" api --paginate --slurp "repos/$repo/commits/$sha/statuses?per_page=100" \
    | jq -r '([.[][] | select(.context == "release/prod-gate")][0]) as $gate
      | if $gate == null then "missing"
        elif $gate.creator.type != "User" then "not-a-person"
        else $gate.state end')
  if [[ "$gate" != success ]]; then
    echo "::notice::Final tag $final waits for release/prod-gate=success on $sha (now: $gate)" >&2
    exit 0
  fi
  git tag -a "$final" "$rc_sha" -m "$final"
  git push "https://x-access-token:${GH_TOKEN:?}@github.com/$repo.git" "refs/tags/$final"
fi
# The RC release is a draft until published here, and only a token with
# push access sees a draft, so this read uses the tag token.
is_draft=$(bash "$gh_retry_script" release view "$rc" --repo "$repo" --json isDraft --jq '.isDraft')
case "$is_draft" in
  true) bash "$gh_retry_script" release edit "$rc" --repo "$repo" --draft=false --prerelease --latest=false ;;
  false) ;;
  *) echo "Could not resolve prerelease publication for $rc" >&2; exit 1 ;;
esac
