import { expect, test } from "bun:test";

import { heldColumnCount, tableAmountColumns } from "./table-columns.logic";
import { tableLayout } from "./table-full-row-spans.logic";

type Cell = string | { colSpan?: number; plainText: string; rowSpan?: number };

const table = (...rows: readonly (readonly Cell[])[]) =>
  rows.map((row) =>
    row.map((cell) => (typeof cell === "string" ? { plainText: cell } : cell)),
  );

const amountsOf = (rows: ReturnType<typeof table>) => [
  ...tableAmountColumns(rows, tableLayout(rows)),
];

test("a column of amounts is one under its heading, blanks and dashes included", () => {
  expect(
    amountsOf(
      table(
        ["Item", "Base", "Rate", "Note"],
        ["Damages", "120 000", "14,25 %", "interest"],
        ["Costs", "3 000", "\u2013", ""],
        ["Fee", "", "21 %", "5"],
      ),
    ),
  ).toEqual([1, 2]);
});

test("a column with words, codes or a single figure stays as it is", () => {
  expect(
    amountsOf(
      table(
        ["Name", "Mixed", "Code", "Once"],
        ["A", "12", "0101", "7"],
        ["B", "from 12 to 14", "0102", ""],
        ["C", "15", "0103", ""],
      ),
    ),
  ).toEqual([]);
});

test("columns are counted past cells that span rows and columns", () => {
  expect(
    amountsOf(
      table(
        [
          { plainText: "Grade", rowSpan: 2 },
          { colSpan: 2, plainText: "Class" },
        ],
        ["1", "2"],
        ["1", "8 260", "8 960"],
        ["2", "8 470", "9 170"],
      ),
    ),
  ).toEqual([1, 2]);
});

test("in a table with uneven rows no column is lined up", () => {
  expect(
    amountsOf(table(["Grade", "Class"], ["1", "1", "2"], ["2", "3", "4"])),
  ).toEqual([]);
});

test("the name of a provision is no amount, and a currency is", () => {
  const isLinedUp = (first: string, second: string) =>
    amountsOf(table(["Item", "Value"], ["a", first], ["b", second])).length > 0;
  for (const [first, second] of [
    ["čl. 5", "čl. 6"],
    ["art. 5", "art. 12"],
    ["č. 5", "č. 6"],
    ["4a", "4b"],
    ["4bis", "5ter"],
  ] as const) {
    expect([first, isLinedUp(first, second)]).toEqual([first, false]);
  }
  for (const [first, second] of [
    ["5 Kč", "120 000 Kč"],
    ["5Kč", "6Kč"],
    ["Kč 5", "Kč 6"],
    ["EUR 5", "EUR 6"],
    ["5 zł", "6 zł"],
    ["5 Ft", "6 Ft"],
    ["Fr. 5", "Fr. 6.50"],
    ["5 лв.", "6 лв."],
    ["US$5", "US$6"],
    ["5 m", "6 m"],
    ["€ 5", "5 %"],
  ] as const) {
    expect([first, isLinedUp(first, second)]).toEqual([first, true]);
  }
});

test("the first column can stay unless a cell of it covers others", () => {
  const canHold = (rows: ReturnType<typeof table>) =>
    heldColumnCount(rows, tableLayout(rows)) > 0;
  expect(canHold(table(["A", "B", "C"], ["Note"], ["1", "2", "3"]))).toBe(true);
  expect(
    canHold(table([{ colSpan: 2, plainText: "Total" }, "3"], ["1", "2", "3"])),
  ).toBe(false);
  // In the second row the first column is held from above.
  expect(
    canHold(
      table(
        [{ plainText: "A", rowSpan: 2 }, "B", "C"],
        [{ colSpan: 2, plainText: "D" }],
      ),
    ),
  ).toBe(true);
});

test("the second column stays too where the first only counts the rows", () => {
  const countOf = (cells: ReturnType<typeof table>) =>
    heldColumnCount(cells, tableLayout(cells));
  const head = ["Grade", "Years", "Pay"];
  expect(
    countOf(table(head, ["1", "up to 2", "10"], ["2", "up to 4", "20"])),
  ).toBe(2);
  expect(
    countOf(table(head, ["1.", "up to 2", "10"], ["2.", "over", "20"])),
  ).toBe(2);
  // Under the headings a row numbers the columns.
  expect(
    countOf(
      table(head, ["1", "2", "3"], ["1", "up to 2", "10"], ["2", "over", "20"]),
    ),
  ).toBe(2);
  // Not every number in turn, a second column of figures, a row without one.
  expect(
    countOf(table(head, ["1", "up to 2", "10"], ["3", "up to 4", "20"])),
  ).toBe(1);
  expect(countOf(table(head, ["1", "2", "10"], ["2", "4", "20"]))).toBe(1);
  expect(countOf(table(head, ["1", "up to 2", "10"], ["2", "", "20"]))).toBe(1);
  expect(
    countOf(
      table(
        head,
        ["1", "up to 2", "10"],
        ["2", { colSpan: 2, plainText: "none" }],
      ),
    ),
  ).toBe(1);
});
