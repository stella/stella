import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import * as v from "valibot";

import { engineVersion, linkedModuleNames } from "./bundle-start";

const reactNative = createRequire(
  path.resolve(import.meta.dir, "../package.json"),
).resolve("react-native/package.json");

describe("starting the exported bundles", () => {
  test("builds the engine release whose compiler wrote them", () => {
    const { version } = v.parse(
      v.object({ version: v.string() }),
      JSON.parse(
        readFileSync(
          createRequire(reactNative).resolve("hermes-compiler/package.json"),
          "utf-8",
        ),
      ),
    );
    expect(engineVersion()).toBe(version);
  });

  test("knows which native modules each platform's build holds", () => {
    const android = linkedModuleNames("android");
    const ios = linkedModuleNames("ios");
    expect(ios.has("ExpoWidgets")).toBe(true);
    expect(android.has("ExpoWidgets")).toBe(false);
    for (const name of ["ExpoLinking", "ExpoSecureStore", "ExpoWebBrowser"]) {
      expect([name, android.has(name), ios.has(name)]).toEqual([
        name,
        true,
        true,
      ]);
    }
  });
});
