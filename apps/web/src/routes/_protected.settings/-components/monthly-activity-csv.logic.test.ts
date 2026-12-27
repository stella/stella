import { expect, test } from "bun:test";

import { activityCsv } from "./monthly-activity-csv.logic";

test("the sheet preserves quoted matter names and localized values", () => {
  expect(
    activityCsv([
      ['A, "B"\nC', "١٢٣"],
      ["Žádost", ""],
    ]),
  ).toBe('\uFEFF"A, ""B""\nC","١٢٣"\r\n"Žádost",""\r\n');
});
test("formula-like labels stay text", () => {
  expect(activityCsv([[" =1", "\t+1", "-1", "@A"]])).toBe(
    `\uFEFF"' =1","'\t+1","'-1","'@A"\r\n`,
  );
});
