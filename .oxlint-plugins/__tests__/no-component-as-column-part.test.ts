import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("a column draws with a function, not with a component's name", async () => {
  const cases = [
    ["const column1 = { cell: ReviewCell };", true],
    ["const column2 = { header: Cells.Review };", true],
    ["const column3 = { footer: memo(Total) };", true],
    ["const column4 = { cell: React.memo(Total) };", true],
    ["const column5 = { cell: ReviewCell satisfies Cell };", true],
    ["const column6 = { cell: () => <ReviewCell /> };", false],
    ["const column7 = { cell: renderAuthorCell };", false],
    ["const column8 = { header: metadataHeader(ClockIcon) };", false],
    ['const column9 = { header: t("common.reason") };', false],
    ["const column10 = { header: HEADER_HEIGHT_PX };", false],
    ["const { header: Header } = parts;", false],
  ] as const;
  const source = cases.map(([line]) => line).join("\n");
  expect(
    await lintSingleRule("no-component-as-column-part", source, {
      sourcePath: "source.tsx",
    }),
  ).toEqual(
    cases.flatMap(([, flagged], index) => (flagged ? [index + 1] : [])),
  );
});
