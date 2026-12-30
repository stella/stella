import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";

import { SANS_FACES } from "../../../packages/ui/src/components/text.shared";
import { SANS_FONTS } from "../app.config";

const APP_ROOT = path.resolve(import.meta.dir, "..");

// Android shows its own font for a name nothing is registered under.
test("every face the app sets text in is registered under that name", () => {
  expect(SANS_FONTS.map(({ face }) => face).toSorted()).toEqual(
    Object.values(SANS_FACES).toSorted(),
  );
});

test("every registered face has its file", () => {
  for (const { path: file } of SANS_FONTS) {
    expect(existsSync(path.join(APP_ROOT, "node_modules", file)), file).toBe(
      true,
    );
  }
});
