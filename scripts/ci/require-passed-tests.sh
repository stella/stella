#!/usr/bin/env bash
# Fails when the cargo test output in a file reports fewer passed tests than
# the floor, or no count at all.
set -euo pipefail
log="$1"
floor="$2"
if ! [[ "$floor" =~ ^[1-9][0-9]*$ ]]; then
  printf 'The floor must be a number above zero, got: "%s"\n' "$floor" >&2
  exit 1
fi
awk -v floor="$floor" '
  /^test result: / {
    lines++
    if (!match($0, /[0-9]+ passed;/)) {
      unread = $0
      exit
    }
    passed += substr($0, RSTART, RLENGTH) + 0
  }
  END {
    if (unread != "") {
      print "No passed count in this line: " unread
      exit 1
    }
    if (lines == 0) {
      print "The output has no \"test result:\" line."
      exit 1
    }
    print passed " tests passed in " lines " result lines; the floor is " floor "."
    exit passed < floor
  }
' "$log"
