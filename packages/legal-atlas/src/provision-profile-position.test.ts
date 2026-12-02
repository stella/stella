/**
 * Terms printed after their values (`366. §`, `(2) bekezdés`) and values a
 * level requires marks around (`(2)`, `/2/`, `[2]`, `a)`, `a.)`), read by a
 * constructed Hungarian-style test profile with constructed citations. No
 * shipped profile declares these fields; the Czech and Slovak readers stay
 * byte-identical (the frozen reader tests).
 */
import { describe, expect, test } from "bun:test";

import { MAGYAR_KOZLONY_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";

import { CZ_PROFILE } from "./cz-provision-citation-profile";
import {
  type JurisdictionProfile,
  provisionProfileProblems,
  readableProfile,
} from "./provision-citation-profile";
import {
  readSectionSubdivisions,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-tools";

const TODAY = "2026-10-14";

const POINT_MARKS = [
  ["", ")"],
  ["", ".)"],
  ["", "/"],
  ["", "./"],
  ["", "."],
] as const;

const HUNGARIAN_TERMS = {
  ...CZ_PROFILE,
  citationTerms: {
    section: "§",
    article: "cikk",
    subsection: "bekezdés",
    letter: "pont",
    point: "alpont",
  },
  sectionTerms: [
    { text: "§", unit: "section", position: "after-value" },
    { text: "§.", unit: "section", position: "after-value" },
    { text: "§-a", unit: "section", position: "after-value" },
    { text: "§-ában", unit: "section", position: "after-value" },
  ],
  subdivisionTerms: [
    { text: "bekezdés", level: "subsection", position: "after-value" },
    { text: "bekezdése", level: "subsection", position: "after-value" },
    { text: "bekezdésében", level: "subsection", position: "after-value" },
    { text: "pont", level: "letter", position: "after-value" },
    { text: "pontja", level: "letter", position: "after-value" },
    { text: "alpont", level: "point", position: "after-value" },
    { text: "mondata", level: "sentence", position: "after-value" },
  ],
  levelValues: {
    subsection: {
      shape: "digits-suffix",
      wrappers: [
        ["(", ")"],
        ["/", "/"],
        ["[", "]"],
      ],
    },
    letter: { shape: "letters-or-digits", wrappers: POINT_MARKS },
    point: { shape: "letters", wrappers: POINT_MARKS },
    sentence: { shape: "digits-or-words", roman: true, closers: ["."] },
  },
  sectionNumberShapes: ["book-colon", "slash-capital"],
  enumerationConnectors: ["és", "vagy", "illetve"],
  rangeConnectors: [],
  andFollowingMarkers: [],
  aliases: [
    {
      spellings: ["Ptk."],
      identifier: { number: 5, year: 2013, collection: "torveny" },
    },
  ],
  titles: [],
  anchor: MAGYAR_KOZLONY_ANCHORS,
} as const satisfies JurisdictionProfile;

const HUNGARIAN_STYLE = readableProfile(HUNGARIAN_TERMS);

const read = (text: string) => {
  const resolution = resolveProvisionCitationWithProfile({
    text,
    profile: HUNGARIAN_STYLE,
    citedOn: TODAY,
    context: "typed-citation",
  });
  if (resolution.status !== "resolved") {
    return resolution.status;
  }
  const { section, book, sectionSuffix, subsection, letter, point } =
    resolution;
  return { section, book, sectionSuffix, subsection, letter, point };
};

describe("a term printed after its value", () => {
  test.each([
    ["Ptk. 366. §-a", { section: 366 }],
    [
      "a Ptk. 6:519. § (2) bekezdése",
      { section: 519, book: "6", subsection: "2" },
    ],
    ["Ptk. 256/A. §-ában", { section: 256, sectionSuffix: "A" }],
    ["Ptk. 82.§. /2/ bekezdése", { section: 82, subsection: "2" }],
    [
      "Ptk. 96. § (1) bekezdés a.) pontja",
      { section: 96, subsection: "1", letter: "a" },
    ],
    [
      "Ptk. 3. § (1) bekezdés c) pont ca/ alpont",
      { section: 3, subsection: "1", letter: "c" },
    ],
  ])("reads %s", (text, expected) => {
    expect(read(text)).toMatchObject(expected);
  });

  test("keeps the sentence of `2. mondata` on the one provision it refines", () => {
    expect(read("Ptk. 76. § (5) bekezdés 2. mondata")).toMatchObject({
      section: 76,
      subsection: "5",
    });
  });

  test.each([
    // One trailing term governs every value listed before it.
    "Ptk. 41. vagy 56. §-a",
    "Ptk. 4. és 5. §-a",
    "Ptk. 76. § (7)-(8) bekezdésében",
    "Ptk. 1:3. § (1) és (2) bekezdése",
  ])("refuses %s as several provisions", (text) => {
    expect(read(text)).toBe("multiple_provisions");
  });
});

describe("a value a level requires marks around", () => {
  test.each([
    ["(2)", "Ptk. 5. § (2) bekezdés"],
    ["/2/", "Ptk. 5. § /2/ bekezdés"],
    ["[2]", "Ptk. 5. § [2] bekezdés"],
  ])("reads the subsection %s", (_marks, text) => {
    expect(read(text)).toMatchObject({ section: 5, subsection: "2" });
  });

  test("reads no subsection from marks that do not pair", () => {
    expect(read("Ptk. 5. § (2/ bekezdés")).toBe("multiple_provisions");
  });

  test("reads the article `a` of `a pontja` as no point", () => {
    // N5: a bare `a` carries none of the point's marks.
    expect(read("Ptk. 6. § (2) bekezdés a pontja")).toMatchObject({
      section: 6,
      subsection: "2",
      letter: null,
    });
  });

  test.each(["a)", "a.)", "a/", "a./", "a."])(
    "reads the point %s",
    (marked) => {
      expect(
        readSectionSubdivisions(
          `(1) bekezdés ${marked} pontja`,
          HUNGARIAN_STYLE,
        )?.value,
      ).toMatchObject({ subsection: "1", letter: "a" });
    },
  );
});

describe("a profile's wrappers", () => {
  const problemsOf = (
    levelValues: NonNullable<JurisdictionProfile["levelValues"]>,
  ) => provisionProfileProblems({ ...HUNGARIAN_TERMS, levelValues });

  test("are read as stated", () => {
    expect(provisionProfileProblems(HUNGARIAN_TERMS)).toEqual([]);
  });

  test.each([
    [
      "closers and wrappers on one level",
      {
        subsection: { shape: "digits", closers: [")"], wrappers: [["(", ")"]] },
      },
      "levelValues: subsection states both closers and wrappers",
    ],
    [
      "no wrapper",
      { subsection: { shape: "digits", wrappers: [] } },
      "levelValues: subsection states no wrapper",
    ],
    [
      "an opening mark of spaces",
      { subsection: { shape: "digits", wrappers: [[" ", ")"]] } },
      "levelValues: subsection has a wrapper opening with spaces only",
    ],
    [
      "a blank closing mark",
      { subsection: { shape: "digits", wrappers: [["(", ""]] } },
      "levelValueWrapperCloses: a blank spelling",
    ],
  ] as const)("refuse %s at load", (_name, levelValues, problem) => {
    expect(problemsOf(levelValues)).toContain(problem);
  });
});

describe("a citation printed by a profile whose terms follow their values", () => {
  test("prints each value before its term, with its marks, and reads back", () => {
    const resolution = resolveProvisionCitationWithProfile({
      text: "Ptk. 6:519. § (2) bekezdés b) pontja",
      profile: HUNGARIAN_STYLE,
      citedOn: TODAY,
      context: "typed-citation",
    });
    expect(resolution.status).toBe("resolved");
    if (resolution.status !== "resolved") {
      return;
    }
    const printed = resolution.citation.replace(
      ` ${resolution.workIdentifier}`,
      "",
    );
    expect(printed).toBe("6:519 § (2) bekezdés b) pont");
    const again = resolveProvisionCitationWithProfile({
      text: `Ptk. ${printed}`,
      profile: HUNGARIAN_STYLE,
      citedOn: TODAY,
      context: "typed-citation",
    });
    expect(again.status === "resolved" ? again.anchor : again.status).toBe(
      resolution.anchor,
    );
  });
});
