import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("compiles each module that has an Android project, and no other", () => {
  const root = mkdtempSync(path.join(tmpdir(), "android modules "));
  try {
    const mobile = path.join(root, "apps/mobile");
    const script = path.join(mobile, "scripts/test-android-keyboard.sh");
    for (const dir of [
      "scripts",
      "apps/mobile/scripts",
      "apps/mobile/android",
      "apps/mobile/modules/first/android",
      "apps/mobile/modules/first/ios",
      "apps/mobile/modules/second-one/android",
      "apps/mobile/modules/apple-only/ios",
    ]) {
      mkdirSync(path.join(root, dir), { recursive: true });
    }
    copyFileSync(
      path.join(import.meta.dir, "test-android-keyboard.sh"),
      script,
    );
    copyFileSync(
      path.resolve(import.meta.dir, "../../../scripts/retry.sh"),
      path.join(root, "scripts/retry.sh"),
    );
    writeFileSync(
      path.join(mobile, "android/gradlew"),
      '#!/bin/sh\necho "$*" >> runs\n',
      { mode: 0o755 },
    );
    const result = spawnSync("bash", [script], {
      env: { PATH: "/usr/bin:/bin", RETRY_DELAYS_SECONDS: "0" },
      encoding: "utf-8",
      maxBuffer: 2 ** 20,
    });
    expect(result.status, result.stderr).toBe(0);
    const [compileRun] = readFileSync(
      path.join(mobile, "android/runs"),
      "utf-8",
    ).split("\n");
    expect(
      compileRun?.split(" ").filter((arg) => arg.endsWith("Kotlin")),
    ).toEqual([":first:compileDebugKotlin", ":second-one:compileDebugKotlin"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
