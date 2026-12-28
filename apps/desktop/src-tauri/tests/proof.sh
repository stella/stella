#!/usr/bin/env bash
# Usage: proof.sh <programs.txt>, one "<test name> <binary>" per line.
set -euo pipefail
programs=$1
binary() { awk -v name="$1" '$1 == name {print $2}' "$programs"; }
probe=$(binary window_probe)
gate=$(binary allocation_session_gate)
failed=0

echo "=== 1. widened probe, 80 starts each, alternating"
with=0
without=0
other=0
for ((run = 0; run < 80; run++)); do
  code=0
  PROBE_SETUP=1 "$probe" > with.log 2>&1 || code=$?
  ((code == 0)) || { with=$((with + 1)); cp with.log with-red.log; }
  code=0
  "$probe" > without.log 2>&1 || code=$?
  if ((code == 3)); then without=$((without + 1)); fi
  if ((code != 0 && code != 3)); then other=$((other + 1)); cp without.log other.log; fi
done
echo "RESULT with setup: $with red of 80"
echo "RESULT without setup: $without red of 80, other exits: $other"
[[ $with -eq 0 && $without -gt 0 && $other -eq 0 ]] || failed=1
[[ ! -e with-red.log ]] || head -c 6000 with-red.log
[[ ! -e other.log ]] || head -c 3000 other.log

for plant in main thread; do
  echo "=== 2. planted in the retry: $plant"
  code=0
  PLANT=$plant "$gate" > planted.log 2>&1 || code=$?
  echo "RESULT planted $plant: exit $code"
  head -c 9000 planted.log
  [[ $code -ne 0 ]] || failed=1
  grep -q 'Fixture>*::retry' planted.log || failed=1
  if [[ $plant == main ]]; then
    grep -q 'allocated by the main thread' planted.log || failed=1
  else
    grep -q 'allocated by another thread' planted.log || failed=1
  fi
done

echo "=== 3. the three tests, 60 starts each"
for name in allocation_clipboard allocation_session_gate allocation_session_upload; do
  red=0
  : > "$name.out"
  for ((run = 0; run < 60; run++)); do
    if ! "$(binary "$name")" >> "$name.out" 2> "$name.err"; then
      red=$((red + 1))
      head -c 6000 "$name.err"
    fi
  done
  echo "RESULT $name: $red red of 60"
  [[ $red -eq 0 ]] || failed=1
  sort "$name.out" | uniq -c
done
exit "$failed"
