import { expect, test } from "bun:test";

import { parseCSV } from "@stll/spreadsheet/csv";

import { activityCsv } from "./monthly-activity-csv.logic";

test("the sheet preserves quoted matter names and localized values", () => {
  expect(
    activityCsv([
      ['A, "B"\nC', "١٢٣"],
      ["Žádost", ""],
    ]),
  ).toBe('\uFEFF"A, ""B""\nC",١٢٣\r\nŽádost,\r\n');
});

test("formula-like labels stay text and round-trip through the shared reader", () => {
  const rows = [[" =1", "\t+1", "-1", "@A"]];
  const csv = activityCsv(rows);
  expect(csv).toBe('\uFEFF"\t =1","\t\t+1","\t-1","\t@A"\r\n');
  expect(parseCSV(csv.slice(1))).toEqual({ status: "success", rows });
});
