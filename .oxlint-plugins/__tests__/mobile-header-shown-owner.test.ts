import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const RULE = "mobile-header-shown-owner";
const lint = async (source: string, sourcePath: string) =>
  await lintSingleRule(RULE, source, { cwd: "scratch", sourcePath });

test("reports a header switched from inside a screen", async () => {
  expect(
    await lint(
      'const ready = Math.random() > 0.5;\nexport const a = { headerShown: true };\nexport const b = { headerShown: ready };\nexport const c = { "headerShown": false };\nexport const d = { title: "Task" };',
      "apps/mobile/src/components/task-editor.tsx",
    ),
  ).toEqual([2, 3, 4]);
});

test.each([
  "apps/mobile/src/components/protected-screens.tsx",
  "apps/mobile/src/app/_layout.tsx",
  "apps/mobile/src/app/(tabs)/_layout.tsx",
])("allows the navigator: %s", async (sourcePath) => {
  expect(
    await lint("export const options = { headerShown: true };", sourcePath),
  ).toEqual([]);
});
