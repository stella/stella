#!/usr/bin/env bash
set -euo pipefail

# The pre-push job classification check. The check compares .github with the
# merge base and never fetches, so in a partial clone the files that clone
# lacks are fetched first, in one round trip. With every file local, this uses
# no network.

scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! RETRY_ATTEMPTS=2 RETRY_DELAYS_SECONDS="${RETRY_DELAYS_SECONDS:-2}" \
  RETRY_ATTEMPT_TIMEOUT_SECONDS=30 \
  bash "$scripts/retry.sh" \
  bash "$scripts/prefetch-comparison-objects.sh" -- .github; then
  cat >&2 <<'MESSAGE'
Job classification did not run: this partial clone lacks some .github files of
the commits it compares with, and fetching them from the remote failed (the
error is above). Your commits were not checked or changed.
Next: check that `git ls-remote origin HEAD` works, then push again.
MESSAGE
  exit 1
fi

exec bun "$scripts/check-ci-job-classification.ts" --pre-push
