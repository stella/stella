#!/usr/bin/env bash
# Compiles the Kotlin of every module in modules/ that has an Android project and
# runs the keyboard's unit tests, in the project `configure-android.sh` leaves
# behind.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../android"
export APP_VARIANT=development EXPO_NO_GIT_STATUS=1 EXPO_NO_TELEMETRY=1

gradle=(./gradlew --no-daemon --console=plain)
tests=:keyboard-dictation:testDebugUnitTest

# Gradle fails on a task it does not know, so a module that autolinking or the
# Kotlin plugin leaves out fails here too.
compile=()
for module in ../modules/*/android; do
  module=${module%/android}
  compile+=(":${module##*/}:compileDebugKotlin")
done

# The dry run compiles and downloads all the tests need, and runs none.
RETRY_ATTEMPTS=2 bash ../../../scripts/retry.sh \
  "${gradle[@]}" "${compile[@]}" "$tests" --test-dry-run
# One run, without a retry: a test that fails now and then fails here.
"${gradle[@]}" --offline "$tests" --rerun
