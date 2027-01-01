#!/usr/bin/env bash
# Hands back the staging power leases one attempt of a release proof took.
#
# staging-wake.sh records the id of every staging-power.yml run it started;
# the proof uploads them per attempt. Each is released by that run id, so a
# lease of anybody else, or of another attempt, is never touched. A proof that
# was started again keeps what it has. Anything that leaves a recorded lease
# unreleased fails this script after every lease was tried, so the failed run
# is reported; that lease ends at its expiry. A lease that is already gone is
# no failure: releasing it is accepted and does nothing.
#
# Environment: GH_TOKEN (this repository, actions: read), STAGING_POWER_TOKEN
# (INFRA_REPO, actions: write), INFRA_REPO, PROOF_RUN, PROOF_ATTEMPT,
# GITHUB_REPOSITORY, RUNNER_TEMP.
set -euo pipefail

: "${PROOF_RUN:?PROOF_RUN is required}" "${PROOF_ATTEMPT:?PROOF_ATTEMPT is required}"
: "${INFRA_REPO:?INFRA_REPO is required}" "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${STAGING_POWER_TOKEN:?STAGING_POWER_TOKEN is required}" "${RUNNER_TEMP:?RUNNER_TEMP is required}"
gh_retry="${GH_RETRY_SCRIPT:-$(dirname "${BASH_SOURCE[0]}")/gh-retry.sh}"

failed=false
unreleased() {
  echo "::error::$1"
  failed=true
}
abandon() {
  unreleased "$1 The staging leases of proof ${PROOF_RUN} end at their expiry."
  exit 1
}

attempt="$(bash "$gh_retry" api "repos/${GITHUB_REPOSITORY}/actions/runs/${PROOF_RUN}" --jq '.run_attempt')" ||
  abandon "Reading the proof run failed."
if [[ "$attempt" != "$PROOF_ATTEMPT" ]]; then
  echo "Proof ${PROOF_RUN} was started again (attempt ${attempt}); its leases stay."
  exit 0
fi

names="$(bash "$gh_retry" api "repos/${GITHUB_REPOSITORY}/actions/runs/${PROOF_RUN}/artifacts?per_page=100" \
  --jq ".artifacts[] | select(.expired | not) | .name | select(test(\"^staging-lease-runs-(wake|proof)-${PROOF_ATTEMPT}\$\"))")" ||
  abandon "Reading the lease records failed."
if [[ -z "$names" ]]; then
  echo "Attempt ${PROOF_ATTEMPT} of proof ${PROOF_RUN} recorded no staging lease."
  exit 0
fi

records="$(mktemp -d "$RUNNER_TEMP/staging-leases.XXXXXX")"
while IFS= read -r name; do
  bash "$gh_retry" run download "$PROOF_RUN" --repo "$GITHUB_REPOSITORY" --name "$name" --dir "$records/$name" ||
    unreleased "Lease record ${name} could not be read; its leases end at their expiry."
done <<<"$names"

run_ids="$(find "$records" -type f -name staging-lease-runs -exec cat {} + | sort -u)"
while IFS= read -r run_id; do
  [[ -n "$run_id" ]] || continue
  if [[ ! "$run_id" =~ ^[0-9]{1,20}$ ]]; then
    echo "::warning::Ignored a lease record that is not a run id."
    continue
  fi
  # A repeated release of the same lease does nothing, so a retry is safe.
  if GH_TOKEN="$STAGING_POWER_TOKEN" bash "$gh_retry" api --method POST \
    "/repos/${INFRA_REPO}/actions/workflows/staging-power.yml/dispatches" \
    -f "ref=main" -f "inputs[action]=release" -f "inputs[run_id]=${run_id}" >/dev/null; then
    echo "Requested the release of the staging lease of run ${run_id}."
  else
    unreleased "Releasing the staging lease of run ${run_id} failed; it ends at its expiry."
  fi
done <<<"$run_ids"

[[ "$failed" == false ]]
