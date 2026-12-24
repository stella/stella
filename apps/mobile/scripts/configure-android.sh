#!/usr/bin/env bash
# Gradle reads every native module's build file here and compiles none. The
# keyboard's labels are generated, so both variants must also package them.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export APP_VARIANT=development EXPO_NO_GIT_STATUS=1 EXPO_NO_TELEMETRY=1

# `--clean` lets a second attempt start over.
RETRY_ATTEMPTS=2 bash ../../scripts/retry.sh \
  bunx --bun expo prebuild --platform android --no-install --clean
cd android
RETRY_ATTEMPTS=2 bash ../../../scripts/retry.sh \
  ./gradlew --no-daemon --console=plain \
  :keyboard-dictation:packageDebugResources \
  :keyboard-dictation:packageReleaseResources

packaged=../modules/keyboard-dictation/android/build/intermediates/packaged_res
for variant in debug release; do
  if ! grep -rq 'name="keyboard_timers"' "$packaged/$variant"; then
    echo "::error::The $variant keyboard has no timer labels"
    exit 1
  fi
done
