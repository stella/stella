import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

for (const [platform, actions, variable, recovers] of [
  ["linux-gnu", "true", "ANDROID_HOME", true],
  ["linux-gnu", "true", "ANDROID_SDK_ROOT", true],
  ["linux-gnu", "false", "ANDROID_HOME", false],
  ["darwin", "true", "ANDROID_HOME", false],
] as const) {
  test(`Android configuration retry on ${platform}, Actions=${actions}, ${variable}`, () => {
    const root = mkdtempSync(path.join(tmpdir(), "android retry "));
    try {
      const sdk = path.join(root, "sdk");
      const ndk = path.join(sdk, "ndk");
      const mobile = path.join(root, "apps/mobile");
      const script = path.join(mobile, "scripts/configure-android.sh");
      for (const dir of [
        "scripts",
        "apps/mobile/scripts",
        "apps/mobile/android",
        "sdk/ndk/26.1.1",
        "sdk/ndk/other",
        "linked",
      ]) {
        mkdirSync(path.join(root, dir), { recursive: true });
      }
      copyFileSync(path.join(import.meta.dir, "configure-android.sh"), script);
      copyFileSync(
        path.resolve(import.meta.dir, "../../../scripts/retry.sh"),
        path.join(root, "scripts/retry.sh"),
      );
      writeFileSync(path.join(root, "bunx"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      writeFileSync(path.join(ndk, "26.1.1/source.properties"), "keep");
      symlinkSync(path.join(root, "linked"), path.join(ndk, "28.1.1"));
      writeFileSync(
        path.join(mobile, "android/gradlew"),
        `#!/bin/bash
set -eu
echo attempt >> attempts
dir="$SDK/ndk/27.1.12297006"
if [[ ! -d "$dir" && ! -e first ]]; then
  touch first
  mkdir "$dir"
  exit 1
fi
[[ ! -d "$dir" ]] || exit 2
mkdir "$dir"
touch "$dir/source.properties"
for variant in debug release; do
  out="../modules/keyboard-dictation/android/build/intermediates/packaged_res/$variant"
  mkdir -p "$out"
  echo 'name="keyboard_timers"' > "$out/timers.xml"
done
`,
        { mode: 0o755 },
      );
      const result = spawnSync("bash", [script], {
        env: {
          PATH: `${root}:/usr/bin:/bin`,
          CI: "true",
          GITHUB_ACTIONS: actions,
          GITHUB_JOB: "mobile-build",
          OSTYPE: platform,
          RUNNER_TEMP: root,
          RETRY_DELAYS_SECONDS: "0",
          SDK: sdk,
          [variable]: sdk,
        },
        encoding: "utf-8",
        maxBuffer: 2 ** 30,
      });
      expect(result.status, result.stderr).toBe(recovers ? 0 : 2);
      expect(readFileSync(path.join(mobile, "android/attempts"), "utf-8")).toBe(
        "attempt\nattempt\n",
      );
      expect(
        existsSync(path.join(ndk, "27.1.12297006/source.properties")),
      ).toBe(recovers);
      expect(
        readFileSync(path.join(ndk, "26.1.1/source.properties"), "utf-8"),
      ).toBe("keep");
      expect(existsSync(path.join(ndk, "other"))).toBe(true);
      expect(existsSync(path.join(ndk, "28.1.1"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
