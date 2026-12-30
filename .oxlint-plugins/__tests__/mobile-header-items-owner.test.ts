import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const lint = async (source: string) =>
  await lintSingleRule("mobile-header-items-owner", source, {
    cwd: "scratch",
    sourcePath: "apps/mobile/src/app/matter/new.tsx",
  });

test("reports a sheet's buttons that only iOS draws", async () => {
  expect(
    await lint(
      "export const options = { unstable_headerLeftItems: () => [], unstable_headerRightItems: () => [] };",
    ),
  ).toEqual([1, 1]);
});

test("accepts buttons both systems draw", async () => {
  expect(
    await lint("export const options = { headerLeft: () => null };"),
  ).toEqual([]);
});
