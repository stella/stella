import { describe, expect, test } from "bun:test";

import {
  DECISION_IDENTIFIER_MAX_LENGTH,
  DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
  isDecisionIdentifier,
  normalizeStructuredDecisionIdentifier,
  shownDecisionIdentifiers,
  splitCaseNumberList,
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
  ])("keeps the single docket %j whole", (value, expected) => {
    expect(splitCaseNumberList(value)).toEqual(expected);
  });

  test("splits a comma list into each number as printed", () => {
    expect(
      splitCaseNumberList("Docket 12-345(L), 12-346(CON), 12-347(CON)"),
    ).toEqual(["Docket 12-345(L)", "12-346(CON)", "12-347(CON)"]);
  });

  test("splits on semicolons where the list has them, keeping internal commas", () => {
    expect(
      splitCaseNumberList("No. 123, Misc.; No. 124, Misc.; No. 125"),
    ).toEqual(["No. 123, Misc.", "No. 124, Misc.", "No. 125"]);
  });

  test("splits a semicolon item again where commas separate numbers inside it", () => {
    expect(
      splitCaseNumberList(
        "Nos. 12-345, 12-346, Orig.; No. 12-347; 12-348, 12-349",
      ),
    ).toEqual([
      "Nos. 12-345",
      "12-346, Orig.",
      "No. 12-347",
      "12-348",
      "12-349",
    ]);
  });

  test("a fragment without a digit joins the next one, or the last one before it", () => {
    expect(splitCaseNumberList("Docket Nos, No, 12-345, 12-346")).toEqual([
      "Docket Nos, No, 12-345",
      "12-346",
    ]);
    expect(splitCaseNumberList("12-345, 12-346, Misc.")).toEqual([
      "12-345",
      "12-346, Misc.",
    ]);
  });

  test("splits at each repetition of the leading label before a number", () => {
    expect(splitCaseNumberList("No. 12-345 No. 12-346 No. 12-347")).toEqual([
      "No. 12-345",
      "No. 12-346",
      "No. 12-347",
    ]);
    expect(
      splitCaseNumberList("No. 12-345 No. 12-346; No. 12-347 No. 12-348"),
    ).toEqual(["No. 12-345", "No. 12-346", "No. 12-347", "No. 12-348"]);
  });

  test("a repeated label not followed by a number, or inside a longer word, stays", () => {
    expect(splitCaseNumberList("No. 12-345 No. pending")).toEqual([
      "No. 12-345 No. pending",
    ]);
    expect(splitCaseNumberList("Case 12 Cases 13")).toEqual([
      "Case 12 Cases 13",
    ]);
  });

  test("drops empty items", () => {
    expect(splitCaseNumberList("12-345,, 12-346, ")).toEqual([
      "12-345",
      "12-346",
    ]);
    expect(splitCaseNumberList(" ; ")).toEqual([]);
  });

  test("reads labels and digits of any script", () => {
    expect(splitCaseNumberList("Дела №, 12-345, 12-346")).toEqual([
      "Дела №, 12-345",
      "12-346",
    ]);
    expect(splitCaseNumberList("قضية ١٢ قضية ١٣")).toEqual([
      "قضية ١٢",
      "قضية ١٣",
    ]);
  });

  test("every item is a digit-bearing substring of the source", () => {
    const value = `Docket Nos, ${Array.from(
      { length: 120 },
      (_, index) => `12-${String(100 + index)}(CON)`,
    ).join(", ")}, Misc.`;
    const items = splitCaseNumberList(value);

    expect(items).toHaveLength(120);
    for (const item of items) {
      expect(value).toContain(item);
      expect(item).toMatch(/\p{Nd}/u);
    }
  });
});

describe("the identifiers a reader is shown", () => {
  const numbered = (count: number): [string, ...string[]] => [
    "No. 1",
    ...Array.from(
      { length: count - 1 },
      (_, index) => `No. ${String(index + 2)}`,
    ),
  ];

  test("a decision within the shown cap shows every identifier", () => {
    expect(
      shownDecisionIdentifiers(numbered(DECISION_IDENTIFIER_SHOWN_MAX_COUNT)),
    ).toEqual({
      identifiers: numbered(DECISION_IDENTIFIER_SHOWN_MAX_COUNT),
      identifiersOmitted: 0,
    });
  });

  test("past the shown cap, the first are shown and the rest counted", () => {
    const shown = shownDecisionIdentifiers(
      numbered(DECISION_IDENTIFIER_STORED_MAX_COUNT),
    );

    expect(shown.identifiers).toEqual(
      numbered(DECISION_IDENTIFIER_SHOWN_MAX_COUNT),
    );
    expect(shown.identifiersOmitted).toBe(
      DECISION_IDENTIFIER_STORED_MAX_COUNT -
        DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
    );
  });
});
