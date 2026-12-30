import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const lint = async (source: string) =>
  await lintSingleRule("mobile-sized-text-fixed", source, {
    cwd: "scratch",
    sourcePath: "apps/mobile/src/components/user-avatar.tsx",
  });

test("reports text sized to its shape that still scales", async () => {
  expect(
    await lint(
      "export const A = ({ size }) => <Text style={{ fontSize: Math.round(size * 0.42) }}>PH</Text>;",
    ),
  ).toEqual([1]);
});

test.each([
  "export const A = ({ size }) => <Text allowFontScaling={false} style={{ fontSize: size / 2 }}>PH</Text>;",
  "export const A = () => <Text style={{ fontSize: 14 }}>Words</Text>;",
])("accepts fixed text, and text with nothing to fit: %s", async (source) => {
  expect(await lint(source)).toEqual([]);
});
