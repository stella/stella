import { describe, expect, test } from "bun:test";

import {
  DECISION_IDENTIFIER_MAX_LENGTH,
  DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
  isDecisionIdentifier,
  normalizeStructuredDecisionIdentifier,
  readCaseNumberList,
  shownDecisionIdentifiers,
} from "./decision-identifier";
import type { DecisionIdentifiers } from "./decision-identifier";

describe("decision identifiers", () => {
  test.each(Object.values(DECISION_IDENTIFIER_TYPES))("accepts %s", (type) => {
    expect(isDecisionIdentifier({ type, value: "published identifier" })).toBe(
      true,
    );
  });

  test("rejects blank identifier values", () => {
    expect(
      isDecisionIdentifier({
        type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        value: " \n ",
      }),
    ).toBe(false);
  });

  test.each(["\u0000", "\u200B", " \uFEFF\u2060\n"])(
    "rejects invisible-only identifier value %j",
    (value) => {
      expect(
        isDecisionIdentifier({
          type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
          value,
        }),
      ).toBe(false);
    },
  );

  test.each([
    DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER,
    DECISION_IDENTIFIER_TYPES.ECLI,
    DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION,
    DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
  ])("rejects %s values that normalize to an empty lookup key", (type) => {
    expect(isDecisionIdentifier({ type, value: "!!!" })).toBe(false);
  });

  test("rejects fields from a different identifier shape", () => {
    expect(
      isDecisionIdentifier({
        type: DECISION_IDENTIFIER_TYPES.ECLI,
        value: "ECLI:XX:COURT:2026:1",
        reporter: "Example Reports",
      }),
    ).toBe(false);
  });

  test("rejects values beyond the shared storage boundary", () => {
    expect(
      isDecisionIdentifier({
        type: DECISION_IDENTIFIER_TYPES.ECLI,
        value: "x".repeat(DECISION_IDENTIFIER_MAX_LENGTH + 1),
      }),
    ).toBe(false);
  });

  test.each([
    [DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER, "AT.99 991", "at99991"],
    [DECISION_IDENTIFIER_TYPES.ECLI, "ECLI:EU:C:2024:123", "euc2024123"],
    [
      DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION,
      "[2024] Example Court 12",
      "2024examplecourt12",
    ],
    [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION, "347 U.S. 483", "347us483"],
  ] as const)(
    "normalizes structured identifier %s",
    (type, value, expected) => {
      expect(
        normalizeStructuredDecisionIdentifier({
          type,
          value,
        }),
      ).toBe(expected);
    },
  );

  test("represents parallel citations as identifiers for one decision", () => {
    const identifiers = [
      {
        type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        value: "A-123",
      },
      {
        type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        value: "12 Example Reports 34",
      },
      {
        type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        value: "56 Parallel Reports 78",
      },
    ] as const satisfies DecisionIdentifiers;

    expect(identifiers).toHaveLength(3);
  });
});

describe("a printed list of case numbers", () => {
  test.each([
    ["No. 12-345", ["No. 12-345"]],
    ["1 Ab 23/2024", ["1 Ab 23/2024"]],
    ["  12-345  ", ["12-345"]],
    ["Misc. Orig.", ["Misc. Orig."]],
    ["12-345 to 12-349", ["12-345 to 12-349"]],
    ["12-345 through 12-349", ["12-345 through 12-349"]],
    ["No. 12-345 through No. 12-349", ["No. 12-345 through No. 12-349"]],
    ["12-345 – 12-349", ["12-345 – 12-349"]],
    ["No. 2,155", ["No. 2,155"]],
    ["No. ١,٢٣٤,٥٦٧", ["No. ١,٢٣٤,٥٦٧"]],
  ])("keeps the single docket %j whole", (value, expected) => {
    expect(readCaseNumberList(value).numbers).toEqual(expected);
  });

  test("splits a comma list into each number as printed", () => {
    expect(
      readCaseNumberList("Docket 12-345(L), 12-346(CON), 12-347(CON)").numbers,
    ).toEqual(["Docket 12-345(L)", "12-346(CON)", "12-347(CON)"]);
  });

  test.each([
    ["Nos. 437, 438, and 439", ["Nos. 437", "438", "439"]],
    ["No. 2,155, 2,156", ["No. 2,155", "2,156"]],
    [" 91-8647 and 91-8743 ", ["91-8647", "91-8743"]],
    ["91-8647 & 91-8743", ["91-8647", "91-8743"]],
    ["91-8647&amp;91-8743", ["91-8647", "91-8743"]],
    ["91-8647(L) 91-8743(CON)", ["91-8647(L)", "91-8743(CON)"]],
    [
      "Nos. 720, 72 Docket 23-1550, 23-1551",
      ["Nos. 720", "72", "Docket 23-1550", "23-1551"],
    ],
    ["Docket No. 23-1550", ["Docket No. 23-1550"]],
    ["12-345 through Docket 12-349", ["12-345 through Docket 12-349"]],

    ["91-8647 to 91-8743, and 91-8745", ["91-8647 to 91-8743", "91-8745"]],
  ])("reads each number from %j", (value, expected) => {
    expect(readCaseNumberList(value).numbers).toEqual(expected);
  });

  test("preserves trailing term and date clauses separately from numbers", () => {
    expect(
      readCaseNumberList("No. 17-761; August Term, 2017; Filed July 3, 2018"),
    ).toEqual({
      numbers: ["No. 17-761"],
      remarks: [
        { type: "term", value: "August Term, 2017" },
        { type: "date", value: "Filed July 3, 2018" },
      ],
    });
    expect(readCaseNumberList("No. 17-761; No. 18, 2019")).toEqual({
      numbers: ["No. 17-761", "No. 18", "2019"],
      remarks: [],
    });
  });

  test("splits on semicolons where the list has them, keeping internal commas", () => {
    expect(
      readCaseNumberList("No. 123, Misc.; No. 124, Misc.; No. 125").numbers,
    ).toEqual(["No. 123, Misc.", "No. 124, Misc.", "No. 125"]);
  });

  test("splits a semicolon item again where commas separate numbers inside it", () => {
    expect(
      readCaseNumberList(
        "Nos. 12-345, 12-346, Orig.; No. 12-347; 12-348, 12-349",
      ).numbers,
    ).toEqual([
      "Nos. 12-345",
      "12-346, Orig.",
      "No. 12-347",
      "12-348",
      "12-349",
    ]);
  });

  test("a fragment without a digit joins the next one, or the last one before it", () => {
    expect(
      readCaseNumberList("Docket Nos, No, 12-345, 12-346").numbers,
    ).toEqual(["Docket Nos, No, 12-345", "12-346"]);
    expect(readCaseNumberList("12-345, 12-346, Misc.").numbers).toEqual([
      "12-345",
      "12-346, Misc.",
    ]);
  });

  test("splits at each repetition of the leading label before a number", () => {
    expect(
      readCaseNumberList("No. 12-345 No. 12-346 No. 12-347").numbers,
    ).toEqual(["No. 12-345", "No. 12-346", "No. 12-347"]);
    expect(
      readCaseNumberList("No. 12-345 No. 12-346; No. 12-347 No. 12-348")
        .numbers,
    ).toEqual(["No. 12-345", "No. 12-346", "No. 12-347", "No. 12-348"]);
  });

  test("a repeated label not followed by a number, or inside a longer word, stays", () => {
    expect(readCaseNumberList("No. 12-345 No. pending").numbers).toEqual([
      "No. 12-345 No. pending",
    ]);
    expect(readCaseNumberList("Case 12 Cases 13").numbers).toEqual([
      "Case 12 Cases 13",
    ]);
  });

  test("drops empty items", () => {
    expect(readCaseNumberList("12-345,, 12-346, ").numbers).toEqual([
      "12-345",
      "12-346",
    ]);
    expect(readCaseNumberList(" ; ").numbers).toEqual([]);
  });

  test("reads labels and digits of any script", () => {
    expect(readCaseNumberList("Дела №, 12-345, 12-346").numbers).toEqual([
      "Дела №, 12-345",
      "12-346",
    ]);
    expect(readCaseNumberList("قضية ١٢ قضية ١٣").numbers).toEqual([
      "قضية ١٢",
      "قضية ١٣",
    ]);
  });

  test("every item is a digit-bearing substring of the source", () => {
    const value = `Docket Nos, ${Array.from(
      { length: 120 },
      (_, index) => `12-${String(100 + index)}(CON)`,
    ).join(", ")}, Misc.`;
    const items = readCaseNumberList(value).numbers;

    expect(items).toHaveLength(120);
    for (const item of items) {
      expect(value).toContain(item);
      expect(item).toMatch(/\p{Nd}/u);
    }
  });
});

describe("the identifiers a reader is shown", () => {
  const numbered = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: `12-${String(1000 + index)}`,
    }));
  const primary = {
    caseNumber: "12-1000",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  };

  test("a decision within the shown cap shows every identifier", () => {
    const shown = shownDecisionIdentifiers(
      numbered(DECISION_IDENTIFIER_SHOWN_MAX_COUNT),
      primary,
    );
    expect([...shown.identifiers]).toEqual(
      numbered(DECISION_IDENTIFIER_SHOWN_MAX_COUNT),
    );
    expect(shown.identifiersOmitted).toBe(0);
    expect(shown.identifiersOmittedByType).toBeUndefined();
  });

  test("past the shown cap, the first are shown and the rest counted", () => {
    const shown = shownDecisionIdentifiers(
      numbered(DECISION_IDENTIFIER_STORED_MAX_COUNT),
      primary,
    );

    expect([...shown.identifiers]).toEqual(
      numbered(DECISION_IDENTIFIER_SHOWN_MAX_COUNT),
    );
    expect(shown.identifiersOmitted).toBe(
      DECISION_IDENTIFIER_STORED_MAX_COUNT -
        DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
    );
    expect(shown.identifiersOmittedByType).toEqual({
      [DECISION_IDENTIFIER_TYPES.CASE_NUMBER]:
        DECISION_IDENTIFIER_STORED_MAX_COUNT -
        DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
    });
  });
});
