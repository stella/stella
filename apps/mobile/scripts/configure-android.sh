#!/usr/bin/env bash
# Gradle reads every native module's build file here and compiles none. The
# keyboard's labels are generated, so both variants must also package them, and
# both merged manifests must keep the app's data on the phone.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export APP_VARIANT=development EXPO_NO_GIT_STATUS=1 EXPO_NO_TELEMETRY=1

# `--clean` lets a second attempt start over.
RETRY_ATTEMPTS=2 bash ../../scripts/retry.sh \
  bunx --bun expo prebuild --platform android --no-install --clean
cd android
# The smoke build already exports the app. For this invocation only, tell React
# Native to omit its JS and DOM bundles without changing Android's build types.
init_dir=$(mktemp -d)
trap 'rm -f "$init_dir/manifest.gradle"; rmdir "$init_dir"' EXIT
cat >"$init_dir/manifest.gradle" <<'GRADLE'
gradle.beforeProject { app ->
    if (app.path == ':app') {
        app.pluginManager.withPlugin('com.facebook.react') {
            def variants = app.extensions.getByName('react').debuggableVariants
            variants.set((variants.get() + ['debug', 'release']).unique())
        }
    }
}
gradle.taskGraph.whenReady { graph ->
    if (graph.hasTask(':app:createBundleReleaseJsAndAssets')) {
        throw new GradleException('Unexpected release bundle task')
    }
}
GRADLE

if [[ ${GITHUB_EVENT_NAME:-} == pull_request && ${GITHUB_JOB:-} == mobile-build ]]; then
  proof=$(mktemp -d "$RUNNER_TEMP/manifest-check.XXXXXXXX")
  cat >>"$init_dir/manifest.gradle" <<'GRADLE'
gradle.taskGraph.whenReady { graph ->
    graph.allTasks.each { task -> println("selected " + task.path) }
}
GRADLE
  start=$SECONDS
fi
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
  ./gradlew --no-daemon --console=plain -I "$init_dir/manifest.gradle" \
  :keyboard-dictation:packageDebugResources \
  :keyboard-dictation:packageReleaseResources \
  :device-privacy:packageDebugResources \
  :device-privacy:packageReleaseResources \
  :app:processDebugMainManifest \
  :app:processReleaseMainManifest

packaged=../modules/keyboard-dictation/android/build/intermediates/packaged_res
for variant in debug release; do
  if ! grep -rq 'name="keyboard_timers"' "$packaged/$variant"; then
    echo "::error::The $variant keyboard has no timer labels"
    exit 1
  fi
done

# Read from the merged manifest: a config plugin or a library can replace what
# the app config and modules/device-privacy ask for.
rules=../modules/device-privacy/android/build/intermediates/packaged_res
domains=(root file database sharedpref external
  device_root device_file device_database device_sharedpref)
for variant in debug release; do
  manifest=$(find "app/build/intermediates/merged_manifest/$variant" -name AndroidManifest.xml || true)
  if [[ ! -f $manifest ]]; then
    echo "::error::The $variant app has no merged manifest to check"
    exit 1
  fi
  for attribute in \
    'android:allowBackup="false"' \
    'android:dataExtractionRules="@xml/stella_data_extraction_rules"' \
    'android:fullBackupContent="@xml/stella_backup_rules"'; do
    if ! grep -Fq "$attribute" "$manifest"; then
      echo "::error::The merged $variant manifest lacks $attribute"
      exit 1
    fi
  done
  for section in cloud-backup device-transfer; do
    if ! grep -rFq "<$section>" "$rules/$variant"; then
      echo "::error::The $variant app has no rules for $section"
      exit 1
    fi
  done
  # One section for Android 11 and lower; cloud and transfer from 12 on.
  for expected in stella_backup_rules:1 stella_data_extraction_rules:2; do
    file=$(find "$rules/$variant" -name "${expected%:*}.xml" || true)
    if [[ ! -f $file ]] || grep -q '<include' "$file"; then
      echo "::error::The $variant ${expected%:*} are missing or include data"
      exit 1
    fi
    for domain in "${domains[@]}"; do
      if [[ $(grep -Fc "<exclude domain=\"$domain\" path=\".\"/>" "$file") != "${expected#*:}" ]]; then
        echo "::error::The $variant ${expected%:*} do not exclude $domain everywhere"
        exit 1
      fi
    done
  done
done

if [[ ${GITHUB_EVENT_NAME:-} == pull_request && ${GITHUB_JOB:-} == mobile-build ]]; then
  echo "Without bundle $((SECONDS - start)) s"
  for variant in debug release; do
    manifest=$(find "app/build/intermediates/merged_manifest/$variant" -name AndroidManifest.xml)
    mv "$manifest" "$proof/$variant.xml"
    echo "Without bundle $variant $(sha256sum <"$proof/$variant.xml")"
  done
  start=$SECONDS
  ./gradlew --no-daemon --no-build-cache --console=plain \
    :keyboard-dictation:packageDebugResources \
    :keyboard-dictation:packageReleaseResources \
    :device-privacy:packageDebugResources \
    :device-privacy:packageReleaseResources \
    :app:processDebugMainManifest \
    :app:processReleaseMainManifest 2>&1 | awk '/^> Task / {print $3}'
  echo "With bundle $((SECONDS - start)) s"
  for variant in debug release; do
    manifest=$(find "app/build/intermediates/merged_manifest/$variant" -name AndroidManifest.xml)
    echo "With bundle $variant $(sha256sum <"$manifest")"
    cmp -s "$proof/$variant.xml" "$manifest"
  done
fi
