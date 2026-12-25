#!/usr/bin/env bash
# Fails when the API started a job or an email before the writes it depends on
# had committed. A running API only reports that and carries on, and the request
# usually succeeds, so no browser test can see it.
#
# Usage: guard-committed-side-effects.sh [api log] [-- command...]
# A command runs first; the log is checked whatever it returns, and its own
# status is kept when the log is clean. For a job whose deadlines leave no room
# for a step of its own.
set -euo pipefail

log=/tmp/api.log
if [[ $# -gt 0 && "$1" != -- ]]; then
  log=$1
  shift
fi
status=0
if [[ "${1:-}" == -- ]]; then
  shift
  "$@" || status=$?
fi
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
exit "$status"
