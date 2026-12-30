import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const lint = async (source: string, sourcePath: string) =>
  await lintSingleRule("mobile-bar-insets-owner", source, {
    cwd: "scratch",
    sourcePath,
  });
const IMPORT =
  'import { useHeaderHeight } from "expo-router/react-navigation";\nexport const useTop = useHeaderHeight;';

test("reports a page that reads the header's height itself", async () => {
  expect(await lint(IMPORT, "apps/mobile/src/app/(tabs)/more.tsx")).toEqual([
    1,
  ]);
});

test("allows the hook that counts every bar", async () => {
  expect(
    await lint(IMPORT, "apps/mobile/src/components/use-bar-insets.ts"),
  ).toEqual([]);
});

test("allows the rest of the navigator", async () => {
  expect(
    await lint(
      'import { ThemeProvider } from "expo-router/react-navigation";\nexport { ThemeProvider };',
      "apps/mobile/src/app/_layout.tsx",
    ),
  ).toEqual([]);
});
