import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const lint = async (source: string, sourcePath: string) =>
  await lintSingleRule("mobile-chevron-owner", source, {
    cwd: "scratch",
    sourcePath,
  });

const CHEVRON =
  'import { ChevronDownIcon } from "@/icons.gen"; export const a = ChevronDownIcon;';

test("reports a chevron without a meaning", async () => {
  expect(await lint(CHEVRON, "apps/mobile/src/components/menu.tsx")).toEqual([
    1,
  ]);
});

test("accepts the file that names the meanings, and its marks", async () => {
  expect(
    await lint(CHEVRON, "apps/mobile/src/components/direction-icons.tsx"),
  ).toEqual([]);
  expect(
    await lint(
      'import { ChoiceIcon } from "@/components/direction-icons"; export const a = ChoiceIcon;',
      "apps/mobile/src/components/menu.tsx",
    ),
  ).toEqual([]);
});
