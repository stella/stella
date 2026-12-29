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
# A failed SDK download can leave a version directory that Gradle treats as
# installed. Set it aside on the Linux build runner before Gradle tries again.
RETRY_ATTEMPTS=2 bash ../../../scripts/retry.sh bash -euc '
  sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
  if [[ ${CI:-} == true && ${GITHUB_ACTIONS:-} == true && ${GITHUB_JOB:-} == mobile-build &&
        $OSTYPE == linux* && $sdk == /* && $sdk != / && ! -L "$sdk/ndk" ]]; then
    for ndk in "$sdk"/ndk/*; do
      [[ ${ndk##*/} =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
      [[ -d "$ndk" && ! -L "$ndk" && ! -e "$ndk/source.properties" ]] || continue
      scratch=$(mktemp -d "${RUNNER_TEMP:?}/partial-ndk.XXXXXXXX")
      mv "$ndk" "$scratch/"
    done
  fi
  exec "$@"
' gradle \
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
