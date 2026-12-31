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

const PRIVACY_MODULE = path.resolve(
  import.meta.dir,
  "../modules/device-privacy/android/src/main",
);

type BackupEdit = {
  file: "manifest" | "rules";
  from: string;
  to: string;
};

/** What the build leaves for the backup check, from the module's own rules. */
const writeBackupOutputs = (mobile: string, edit: BackupEdit | null) => {
  const attributes =
    /<application([^>]*?)\/>/u.exec(
      readFileSync(path.join(PRIVACY_MODULE, "AndroidManifest.xml"), "utf-8"),
    )?.[1] ?? "";
  const applied = (file: BackupEdit["file"], text: string) =>
    edit?.file === file ? text.replaceAll(edit.from, () => edit.to) : text;
  for (const variant of ["debug", "release"]) {
    const manifests = path.join(
      mobile,
      `android/app/build/intermediates/merged_manifest/${variant}/task`,
    );
    const rules = path.join(
      mobile,
      `modules/device-privacy/android/build/intermediates/packaged_res/${variant}/task/xml`,
    );
    mkdirSync(manifests, { recursive: true });
    mkdirSync(rules, { recursive: true });
    writeFileSync(
      path.join(manifests, "AndroidManifest.xml"),
      applied(
        "manifest",
        `<application android:allowBackup="false"${attributes}/>`,
      ),
    );
    for (const name of [
      "stella_backup_rules.xml",
      "stella_data_extraction_rules.xml",
    ]) {
      writeFileSync(
        path.join(rules, name),
        applied(
          "rules",
          readFileSync(path.join(PRIVACY_MODULE, "res/xml", name), "utf-8"),
        ),
      );
    }
  }
};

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
printf '%s\\n' "$@" > arguments
if [[ $3 == -I ]]; then
  cp "$4" manifest.gradle
fi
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
      writeBackupOutputs(mobile, null);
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
      const args = readFileSync(path.join(mobile, "android/arguments"), "utf-8")
        .trim()
        .split("\n");
      expect(args).toContain("-I");
      expect(args).not.toContain("-x");
      const init = readFileSync(
        path.join(mobile, "android/manifest.gradle"),
        "utf-8",
      );
      expect(init).toContain(
        "app.extensions.getByName('react').debuggableVariants",
      );
      expect(init).toContain("variants.get() + ['debug', 'release']");
      expect(init).toContain(
        "graph.hasTask(':app:createBundleReleaseJsAndAssets')",
      );
      expect(args).toContain(":app:processDebugMainManifest");
      expect(args).toContain(":app:processReleaseMainManifest");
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

const BACKUP_CASES: readonly (readonly [string, BackupEdit | null])[] = [
  ["the module's own rules", null],
  [
    "backup turned on",
    {
      file: "manifest",
      from: 'allowBackup="false"',
      to: 'allowBackup="true"',
    },
  ],
  [
    "another library's transfer rules",
    {
      file: "manifest",
      from: "@xml/stella_data_extraction_rules",
      to: "@xml/secure_store_data_extraction_rules",
    },
  ],
  [
    "a domain left out",
    {
      file: "rules",
      from: '<exclude domain="device_file" path="."/>',
      to: "",
    },
  ],
  [
    "no transfer section",
    { file: "rules", from: "device-transfer", to: "other" },
  ],
  [
    "included data",
    {
      file: "rules",
      from: '<exclude domain="root" path="."/>',
      to: '<exclude domain="root" path="."/><include domain="file" path="."/>',
    },
  ],
];

for (const [what, edit] of BACKUP_CASES) {
  test(`Android build check with ${what}`, () => {
    const root = mkdtempSync(path.join(tmpdir(), "android backup "));
    try {
      const mobile = path.join(root, "apps/mobile");
      const script = path.join(mobile, "scripts/configure-android.sh");
      for (const dir of [
        "scripts",
        "apps/mobile/scripts",
        "apps/mobile/android",
      ]) {
        mkdirSync(path.join(root, dir), { recursive: true });
      }
      copyFileSync(path.join(import.meta.dir, "configure-android.sh"), script);
      copyFileSync(
        path.resolve(import.meta.dir, "../../../scripts/retry.sh"),
        path.join(root, "scripts/retry.sh"),
      );
      for (const command of ["bunx", "apps/mobile/android/gradlew"]) {
        writeFileSync(path.join(root, command), "#!/bin/sh\nexit 0\n", {
          mode: 0o755,
        });
      }
      for (const variant of ["debug", "release"]) {
        const labels = path.join(
          mobile,
          `modules/keyboard-dictation/android/build/intermediates/packaged_res/${variant}`,
        );
        mkdirSync(labels, { recursive: true });
        writeFileSync(
          path.join(labels, "timers.xml"),
          'name="keyboard_timers"',
        );
      }
      writeBackupOutputs(mobile, edit);
      const result = spawnSync("bash", [script], {
        env: {
          PATH: `${root}:/usr/bin:/bin`,
          RETRY_DELAYS_SECONDS: "0",
        },
        encoding: "utf-8",
        maxBuffer: 2 ** 30,
      });
      expect(result.status, result.stdout + result.stderr).toBe(
        edit === null ? 0 : 1,
      );
      if (edit !== null) {
        expect(result.stdout).toContain("::error::The ");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
