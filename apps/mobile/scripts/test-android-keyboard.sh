#!/usr/bin/env bash
# Compiles the Android keyboard and runs its unit tests, in the project
# `configure-android.sh` leaves behind.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../android"
export APP_VARIANT=development EXPO_NO_GIT_STATUS=1 EXPO_NO_TELEMETRY=1

gradle=(./gradlew --no-daemon --console=plain)
tests=:keyboard-dictation:testDebugUnitTest

# The dry run compiles and downloads all the tests need, and runs none.
RETRY_ATTEMPTS=2 bash ../../../scripts/retry.sh \
  "${gradle[@]}" "$tests" --test-dry-run
# One run, without a retry: a test that fails now and then fails here.
"${gradle[@]}" --offline "$tests" --rerun
