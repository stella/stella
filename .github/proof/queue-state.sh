#!/usr/bin/env bash
# Prints every queue's job counts and the reasons of failed jobs.
set -uo pipefail
cli() { docker compose --profile dev exec -T valkey valkey-cli "$@"; }
cli --scan --pattern '*:meta' | sort | while IFS= read -r meta; do
  queue=${meta%:meta}
  printf '%s waiting=%s active=%s delayed=%s prioritized=%s failed=%s completed=%s\n' "$queue" \
    "$(cli llen "$queue:wait" </dev/null)" "$(cli llen "$queue:active" </dev/null)" \
    "$(cli zcard "$queue:delayed" </dev/null)" "$(cli zcard "$queue:prioritized" </dev/null)" \
    "$(cli zcard "$queue:failed" </dev/null)" "$(cli zcard "$queue:completed" </dev/null)"
  cli zrange "$queue:failed" 0 9 </dev/null | while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    printf '  failed %s: %s\n' "$id" "$(cli hget "$queue:$id" failedReason </dev/null)"
  done
done
