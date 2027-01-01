import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (lines: readonly string[]) =>
  await lintSingleRule("no-component-as-column-part", lines.join("\n"), {
    sourcePath: "source.tsx",
  });

test("a component's name, plain or wrapped, is reported as a column part", async () => {
  const lines = [
    "const column1 = { cell: ReviewCell };",
    "const column2 = { header: Cells.Review };",
    "const column3 = { footer: memo(Total) };",
    "const column4 = { cell: React.memo(Total) };",
    "const column5 = { cell: ReviewCell satisfies Cell };",
    "const column6 = { cell: C };",
    "const column7 = { cell: A1b };",
  ];
  expect(await lint(lines)).toEqual(lines.map((_line, index) => index + 1));
});

test("a function, a call and a constant are fine as a column part", async () => {
  expect(
    await lint([
      "const column1 = { cell: () => <ReviewCell /> };",
      "const column2 = { cell: renderAuthorCell };",
      "const column3 = { header: metadataHeader(ClockIcon) };",
      'const column4 = { header: t("common.reason") };',
      "const column5 = { header: HEADER_HEIGHT_PX };",
      "const column6 = { header: ID };",
      "const column7 = { header: A1 };",
      "const { header: Header } = parts;",
    ]),
  ).toEqual([]);
});
