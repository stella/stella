#!/usr/bin/env bash
# Repeats one playground spec. $1: unchanged | file | probe
cd "$(dirname "$0")/.." || exit 2
if [ ! -f .env ]; then set -a; . ./.env.example; set +a; fi
spec=e2e/ui-playground/chat-composer-reference.geometry.spec.ts
if [ "$1" = fresh ]; then
  # The four files of one CI leg, each round on a server without a cache.
  hung=0
  for round in $(seq 1 12); do
    [ "$SECONDS" -gt 1000 ] && break
    rm -rf node_modules/.vite
    bun run test:e2e:ui-playground e2e/ui-playground/{chat-composer-reference,entry-row,pdf-fit-width,registry-part-3}.geometry.spec.ts --workers 4 --reporter line --output "test-results/round-$round" > ".hang-$round.log" 2>&1 || hung=1
    echo "round $round after $SECONDS s: $(uptime)"
    tr '\r' '\n' < ".hang-$round.log" | grep -a -E "TAB-HANG|[0-9]+ (passed|failed|flaky|did not run)|Error:|Test timeout" | cut -c1-1500 | sort | uniq -c
  done
  exit $hung
fi
case "$1" in
  unchanged) args=("$spec" --grep "inline pill hints follow keyboard focus" --repeat-each 60) ;;
  file) args=("$spec" --repeat-each 6) ;;
  probe) args=(e2e/ui-playground/tab-hang-probe.geometry.spec.ts --repeat-each 60) ;;
  *) exit 2 ;;
esac
bun run test:e2e:ui-playground "${args[@]}" --workers 4 --reporter line > .hang.log 2> .hang.err
code=$?
uptime
tr '\r' '\n' < .hang.log | grep -a -E "TAB-HANG|[0-9]+ (passed|failed|flaky|did not run)|Error:|Test timeout" | cut -c1-1500 | sort | uniq -c | sort -rn | head -60
tail -c 1500 .hang.err
exit $code
