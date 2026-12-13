import { describe, expect, test } from "bun:test";

import {
  normalizeUsDocketKeys,
  readCaseNumberList,
} from "./decision-docket-list";
import {
  courtListenerClusterReference,
  DECISION_IDENTIFIER_MAX_LENGTH,
  DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
  isDecisionIdentifier,
  normalizeStructuredDecisionIdentifier,
  shownDecisionIdentifiers,
} from "./decision-identifier";
import type { DecisionIdentifiers } from "./decision-identifier";

describe("decision identifiers", () => {
  test.each(Object.values(DECISION_IDENTIFIER_TYPES))("accepts %s", (type) => {
    const value =
      type === DECISION_IDENTIFIER_TYPES.SOURCE_RECORD
        ? courtListenerClusterReference("383875")
        : "published identifier";
    expect(isDecisionIdentifier({ type, value })).toBe(true);
  });

  test.each(["383875", "CourtListener 383875", "CourtListener #12-345"])(
    "rejects a malformed source record %j",
    (value) => {
      expect(
        isDecisionIdentifier({
          type: DECISION_IDENTIFIER_TYPES.SOURCE_RECORD,
          value,
        }),
      ).toBe(false);
    },
  );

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

const printedNumbers = (docket: string) =>
  readCaseNumberList(docket).items.map(({ original }) => original);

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
    ["No. 6,783", ["No. 6,783"]],
    ["No. ١,٢٣٤,٥٦٧", ["No. ١,٢٣٤,٥٦٧"]],
  ])("keeps the single docket %j whole", (value, expected) => {
    expect(printedNumbers(value)).toEqual(expected);
  });

  test.each([
    ["No. B782431", ["b782431"]],
    ["Case No. C86-4217", ["c86-4217"]],
    ["No. 74-82651 (L), No. 74-82652 (CON)", ["74-82651", "74-82652"]],
    ["No. 46 (6,871), No. 47 (Q. Z.)", ["46", "47"]],
    ["No. 57-683/57-684", ["57-683", "57-684"]],
    ["57-683/57-684/57-685", ["57-683", "57-684", "57-685"]],
    ["No. 57-683/57-684 (CON)", ["57-683", "57-684"]],
    ["No. 57-683 / No. 57-684 (CON)", ["57-683", "57-684"]],
    ["22 Cdo 816/2025", ["22 cdo 816/2025"]],
    ["C-826/24", ["c-826/24"]],
    ["Misc. 23; No. 24, Misc.", ["23", "24"]],
    ["No. 24, Misc., No. 27", ["24", "27"]],
    ["No. 5, Orig., No. 6, Orig.", ["5 orig", "6 orig"]],
    ["Docket Nos, No, 12-345, 12-346", ["12-345", "12-346"]],
    ["No. 12-345,346-789", ["12-345", "346-789"]],
    ["No. 6,783", ["6,783"]],
    ["No. 74-82651 (L, CON), No. 74-82652", ["74-82651", "74-82652"]],
  ])(
    "normalizes the printed docket %j to idempotent keys",
    (value, expected) => {
      const keys = normalizeUsDocketKeys(value);
      expect(keys).toEqual(expected);
      expect(keys.flatMap((key) => normalizeUsDocketKeys(key))).toEqual(keys);
    },
  );

  test("keeps typed parenthetical qualifiers while removing them from the key", () => {
    const { items } = readCaseNumberList("No. 46 (6,871), No. 47 (Q. Z.)");
    expect(items.map(({ suffixQualifiers }) => suffixQualifiers)).toEqual([
      [{ type: "docket-suffix", value: "(6,871)" }],
      [{ type: "docket-suffix", value: "(Q. Z.)" }],
    ]);
  });

  test("a slash-separated docket keeps its own suffix qualifier", () => {
    const { items } = readCaseNumberList("No. 57-683 / No. 57-684 (CON)");
    expect(
      items.map(({ original, suffixQualifiers }) => ({
        original,
        suffixQualifiers,
      })),
    ).toEqual([
      { original: "No. 57-683", suffixQualifiers: [] },
      {
        original: "No. 57-684 (CON)",
        suffixQualifiers: [{ type: "docket-suffix", value: "(CON)" }],
      },
    ]);
  });

  test.each([
    ["No. 12-345 (see No. 12-346)", "12-345", "(see No. 12-346)"],
    ["No. 46 (formerly No. 47)", "46", "(formerly No. 47)"],
    ["Case 46 (formerly Case 47)", "case 46", "(formerly Case 47)"],
  ])(
    "%j protects the embedded label and separates an adjacent docket",
    (printed, expectedKey, qualifier) => {
      const { items } = readCaseNumberList(`${printed} No. 48`);
      expect(
        items.map(({ original, key, suffixQualifiers }) => ({
          original,
          key,
          suffixQualifiers,
        })),
      ).toEqual([
        {
          original: printed,
          key: expectedKey,
          suffixQualifiers: [{ type: "docket-suffix", value: qualifier }],
        },
        { original: "No. 48", key: "48", suffixQualifiers: [] },
      ]);
    },
  );

  test("court labels and consolidation connectors delimit bare docket keys", () => {
    const { items } = readCaseNumberList(
      "No. 72-63851. Tax Ct. Nos. 7654-82; Dockets 37-96442; Appeal 53-731; Civil Action No. 24-85152 consolidated with: 24-85153, 24-85154; Consolidated with 24-85155",
    );
    expect(items.map(({ number }) => number)).toEqual([
      "72-63851",
      "7654-82",
      "37-96442",
      "53-731",
      "24-85152",
      "24-85153",
      "24-85154",
      "24-85155",
    ]);
    expect(items.at(1)).toEqual({
      number: "7654-82",
      original: "Tax Ct. Nos. 7654-82",
      qualifier: { type: "docket-label", value: "Tax Ct. Nos." },
      key: "7654-82",
      suffixQualifiers: [],
    });
  });

  test("keeps a labeled range together with both printed qualifiers", () => {
    const { items } = readCaseNumberList(
      "Docket 74-82651 through Docket 74-82654",
    );
    expect(items).toEqual([
      {
        original: "Docket 74-82651 through Docket 74-82654",
        number: "74-82651 through 74-82654",
        qualifier: { type: "docket-label", value: "Docket" },
        rangeEndQualifier: { type: "docket-label", value: "Docket" },
        endpointNumbers: ["74-82651", "74-82654"],
        key: "74-82651 through 74-82654",
        suffixQualifiers: [],
      },
    ]);
  });

  test("a written range has keys for the original and the two printed endpoints", () => {
    expect(normalizeUsDocketKeys("Nos. 74-82651 thru 74-82654")).toEqual([
      "74-82651 thru 74-82654",
      "74-82651",
      "74-82654",
    ]);
  });

  test.each([
    ["17-40052 Summary Calendar", "17-40052", "Summary Calendar"],
    ["No. 74-82651 (Summary Calendar)", "74-82651", "Summary Calendar"],
    ["48-73619 Conference Calendar", "48-73619", "Conference Calendar"],
    ["No. 46-73918 (Conference Calendar)", "46-73918", "Conference Calendar"],
  ])("%j keeps its designation as a typed remark", (docket, key, value) => {
    const { items, remarks } = readCaseNumberList(docket);
    expect(items.map((item) => item.key)).toEqual([key]);
    expect(remarks).toEqual([{ type: "designation", value }]);
  });

  test("preserves ordinary identifier items next to a four-digit number", () => {
    const { items, remarks } = readCaseNumberList("No. 5; Misc. 23, 1024");
    expect(items.map(({ original }) => original)).toEqual([
      "No. 5",
      "Misc. 23",
      "1024",
    ]);
    expect(items.map(({ number }) => number)).toEqual(["5", "23", "1024"]);
    expect(remarks).toEqual([]);
  });

  test("splits a comma list into each number as printed", () => {
    expect(
      printedNumbers("Docket 12-345(L), 12-346(CON), 12-347(CON)"),
    ).toEqual(["Docket 12-345(L)", "12-346(CON)", "12-347(CON)"]);
  });

  test.each([
    ["Nos. 634, 635, and 636", ["Nos. 634", "635", "636"]],
    ["No. 6,783, 6,784", ["No. 6,783", "6,784"]],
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
    expect(printedNumbers(value)).toEqual(expected);
  });

  test("preserves trailing term and date clauses separately from numbers", () => {
    expect(
      readCaseNumberList("No. 37-851; August Term, 2017; Filed July 3, 2018")
        .remarks,
    ).toEqual([
      { type: "term", value: "August Term, 2017" },
      { type: "date", value: "Filed July 3, 2018" },
    ]);
    const result = readCaseNumberList("No. 37-851; No. 48, 2039");
    expect(result.items.map(({ number }) => number)).toEqual([
      "37-851",
      "48",
      "2039",
    ]);
    expect(result.remarks).toEqual([]);
  });

  test("splits on semicolons where the list has them, keeping internal commas", () => {
    expect(printedNumbers("No. 123, Misc.; No. 124, Misc.; No. 125")).toEqual([
      "No. 123, Misc.",
      "No. 124, Misc.",
      "No. 125",
    ]);
  });

  test("original jurisdiction labels belong to the preceding docket", () => {
    expect(printedNumbers("No. 5, Orig., No. 6, Orig., No. 7")).toEqual([
      "No. 5, Orig.",
      "No. 6, Orig.",
      "No. 7",
    ]);
  });

  test("splits a semicolon item again where commas separate numbers inside it", () => {
    expect(
      printedNumbers("Nos. 12-345, 12-346, Orig.; No. 12-347; 12-348, 12-349"),
    ).toEqual([
      "Nos. 12-345",
      "12-346, Orig.",
      "No. 12-347",
      "12-348",
      "12-349",
    ]);
  });

  test("a fragment without a digit joins the next one, or the last one before it", () => {
    expect(printedNumbers("Docket Nos, No, 12-345, 12-346")).toEqual([
      "Docket Nos, No, 12-345",
      "12-346",
    ]);
    expect(printedNumbers("12-345, 12-346, Misc.")).toEqual([
      "12-345",
      "12-346, Misc.",
    ]);
  });

  test("splits at each repetition of the leading label before a number", () => {
    expect(printedNumbers("No. 12-345 No. 12-346 No. 12-347")).toEqual([
      "No. 12-345",
      "No. 12-346",
      "No. 12-347",
    ]);
    expect(
      printedNumbers("No. 12-345 No. 12-346; No. 12-347 No. 12-348"),
    ).toEqual(["No. 12-345", "No. 12-346", "No. 12-347", "No. 12-348"]);
  });

  test("a repeated label not followed by a number, or inside a longer word, stays", () => {
    expect(printedNumbers("No. 12-345 No. pending")).toEqual([
      "No. 12-345 No. pending",
    ]);
    expect(printedNumbers("Case 12 Cases 13")).toEqual(["Case 12 Cases 13"]);
  });

  test("drops empty items", () => {
    expect(printedNumbers("12-345,, 12-346, ")).toEqual(["12-345", "12-346"]);
    expect(printedNumbers(" ; ")).toEqual([]);
  });

  test("reads labels and digits of any script", () => {
    expect(printedNumbers("Дела №, 12-345, 12-346")).toEqual([
      "Дела №, 12-345",
      "12-346",
    ]);
    expect(printedNumbers("قضية ١٢ قضية ١٣")).toEqual(["قضية ١٢", "قضية ١٣"]);
  });

  test("every item is a digit-bearing substring of the source", () => {
    const value = `Docket Nos, ${Array.from(
      { length: 120 },
      (_, index) => `12-${String(100 + index)}(CON)`,
    ).join(", ")}, Misc.`;
    const items = printedNumbers(value);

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
