import { describe, expect, test } from "bun:test";

import { contributorsOfAuthorNames } from "@stll/api-contract/library-contributors";

import {
  contributorsOfRows,
  EMPTY_PERSON,
  newRow,
  pastedNames,
  proposedSplit,
  rowsOf,
} from "./contributors.logic";

// Every person here is invented.

describe("the people of a book in its dialog", () => {
  test("names stored as whole strings are saved back untouched", () => {
    const stored = contributorsOfAuthorNames([
      "JUDr. Jana Smyšlená, Ph.D.",
      "Marie van der Příklad",
    ]);
    expect(contributorsOfRows(rowsOf(stored))).toEqual(stored);
  });

  test("a book without people opens with one row, which is not saved", () => {
    const rows = rowsOf([]);
    expect(rows).toHaveLength(1);
    expect(contributorsOfRows(rows)).toEqual([]);
  });

  test("a single name typed as the first name is filed as the surname", () => {
    expect(
      contributorsOfRows([
        newRow({ role: "editor", name: { ...EMPTY_PERSON, given: " Vzor " } }),
      ]),
    ).toEqual([
      { role: "editor", name: { type: "person", family: "Vzor", given: "" } },
    ]);
  });

  test("a split is proposed for a person and not for an institution", () => {
    expect(proposedSplit("JUDr. Jana Smyšlená, Ph.D.")).toEqual({
      family: "Smyšlená",
      given: "Jana",
      titles: ["JUDr.", "Ph.D."],
    });
    expect(proposedSplit("Marie van der Příklad")).toMatchObject({
      family: "van der Příklad",
      given: "Marie",
    });
    expect(proposedSplit("Ústav fiktivního práva")).toBeNull();
  });

  test("only a list is split on paste", () => {
    expect(pastedNames("Smyšlená, Jana")).toEqual([]);
    expect(pastedNames("Smyšlená, Jana; Petr Ukázka")).toEqual([
      { type: "person", family: "Smyšlená", given: "Jana" },
      { type: "unsplit", name: "Petr Ukázka" },
    ]);
  });
});
