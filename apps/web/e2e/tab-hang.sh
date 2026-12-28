#!/usr/bin/env bash
# Repeats one playground spec. $1: unchanged | file | probe
cd "$(dirname "$0")/.." || exit 2
spec=e2e/ui-playground/chat-composer-reference.geometry.spec.ts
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
