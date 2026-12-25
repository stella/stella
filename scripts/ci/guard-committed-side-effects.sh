#!/usr/bin/env bash
# Fails when the API started a job or an email before the writes it depends on
# had committed. A running API only reports that and carries on, and the request
# usually succeeds, so no browser test can see it.
#
# Usage: guard-committed-side-effects.sh [api log]
set -euo pipefail

log="${1:-/tmp/api.log}"
if [[ ! -s "$log" ]]; then
  echo "::error::No API log at $log, so it cannot be checked."
  exit 1
fi

# The log mixes JSON records with plain lines from the runtime.
operations=$(jq -Rr '
  fromjson?
  | objects
  | select(.message == "commit_effects.uncommitted_side_effect")
  | .operation // "an unnamed operation"
' "$log" | sort | uniq -c)

if [[ -n "$operations" ]]; then
  while read -r count operation; do
    echo "::error::$operation started before its caller's writes committed (${count}x). Request it through afterCommit (apps/api/src/lib/idempotency/commit-effects.ts)."
  done <<< "$operations"
  exit 1
fi
echo "Every job and email started after its writes committed."
