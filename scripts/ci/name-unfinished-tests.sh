#!/usr/bin/env bash
# Names the tests of a `cargo test` run that had started and have no result.
#   name-unfinished-tests.sh <log of the run>
# libtest prints a test when it ends, or once it has run for over 60 seconds, so
# a run that stopped earlier gives only a count. This never fails the job: the
# step that ran the tests already did.
set -euo pipefail

log="${1:?usage: name-unfinished-tests.sh <log>}"
if [ ! -r "$log" ]; then
  echo "No test output was written: the run stopped before its first line."
  exit 0
fi

awk '
  { sub(/\r$/, ""); gsub(/\033\[[0-9;]*m/, "") }
  # Test programs run one after another and may share test names. Only the line
  # from cargo separates them: a test may itself start a test program, whose
  # "running" and "test result" lines stand between those of the outer one.
  /^ +Running .+ \(.+\)$/ { split("", slow); order = total = ended = 0; next }
  /^running [0-9]+ tests?$/ { total += $2; next }
  /^test .+ has been running for over [0-9]+ seconds$/ {
    name = $0
    sub(/^test /, "", name)
    sub(/ has been running for over [0-9]+ seconds$/, "", name)
    slow[name] = 1
    names[++order] = name
    next
  }
  /^test .+ \.\.\. (ok|FAILED|ignored)/ {
    name = $0
    sub(/^test /, "", name)
    sub(/ \.\.\. (ok|FAILED|ignored).*$/, "", name)
    sub(/ - should panic.*$/, "", name)
    delete slow[name]
    ended++
  }
  END {
    for (i = 1; i <= order; i++) {
      if (names[i] in slow) { print "Still running: " names[i]; found = 1 }
    }
    if (found) exit
    if (total > ended) {
      print total - ended " of " total " tests have no result; none had run for over 60 seconds."
    } else {
      print "No test was still running."
    }
  }
' "$log"
