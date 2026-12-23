#!/usr/bin/env bash
# Gradle reads every native module's build file here and compiles none.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export APP_VARIANT=development EXPO_NO_GIT_STATUS=1 EXPO_NO_TELEMETRY=1

bunx --bun expo prebuild --platform android --no-install
cd android
RETRY_ATTEMPTS=2 bash ../../../scripts/retry.sh \
  ./gradlew --no-daemon --console=plain help
