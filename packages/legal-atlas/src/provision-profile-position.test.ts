/**
 * Terms printed after their values (`366. §`, `(2) bekezdés`) and values a
 * level requires marks around (`(2)`, `/2/`, `[2]`, `a)`, `a.)`), read by a
 * constructed Hungarian-style test profile with constructed citations. No
 * shipped profile declares these fields; the Czech and Slovak readers stay
 * byte-identical (the frozen reader tests).
 */
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { MAGYAR_KOZLONY_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";
import { assertProperty } from "@stll/property-testing";

import { CZ_PROFILE } from "./cz-provision-citation-profile";
import {
  type JurisdictionProfile,
  provisionProfileProblems,
  readableProfile,
} from "./provision-citation-profile";
import {
  checkProvisionPathWithProfile,
  readAnchorCitation,
  readSectionSubdivisions,
  renderProvisionAnchor,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-tools";
import { roundTripReport } from "./provision-profile-round-trip.test-support";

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
    // The sign, its own period, then a case ending, beside a `.` closer.
    { text: "§.-a", unit: "section", position: "after-value" },
    { text: "§.-ában", unit: "section", position: "after-value" },
  ],
  subdivisionTerms: [
    { text: "bekezdés", level: "subsection", position: "after-value" },
    { text: "bekezdése", level: "subsection", position: "after-value" },
    { text: "bekezdésében", level: "subsection", position: "after-value" },
    { text: "pont", level: "letter", position: "after-value" },
    { text: "pontja", level: "letter", position: "after-value" },
    { text: "alpont", level: "point", position: "after-value" },
    { text: "alpontja", level: "point", position: "after-value" },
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
  ])("reads %s", (text, expected) => {
    expect(read(text)).toMatchObject(expected);
  });

  test.each([
    // A sub-point the level's shape does not read: the deeper provision is
    // named but not read, so no answer is given at the point above it.
    "Ptk. 3. § (1) bekezdés c) pont ca/ alpont",
    "Ptk. 3. § (1) bekezdés b) pont ba) alpontja",
  ])("refuses %s rather than answer with the provision above it", (text) => {
    expect(read(text)).toBe("multiple_provisions");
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

  test("reads no point from a bare `a`, and gives no answer above it", () => {
    // N5: a bare `a` carries none of the point's marks, so it is no point;
    // the point it names is left unread, so no answer is given at the
    // subsection above it either.
    expect(read("Ptk. 6. § (2) bekezdés a pontja")).toBe("multiple_provisions");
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

type Wrapper = readonly [string, string];

/** Subsection wrappers that read `(12)` as 2 once printed: refused at load. */
const OPENER_INSIDE_ANOTHER: readonly Wrapper[] = [
  ["(", ")"],
  ["(1", ")"],
  ["/", "/"],
];

describe("a profile whose marks a reader could misread", () => {
  const withWrappers = (
    levelValues: NonNullable<JurisdictionProfile["levelValues"]>,
  ) => provisionProfileProblems({ ...HUNGARIAN_TERMS, levelValues });

  test.each([
    [
      "an opening mark with a digit, beginning another (the reviewed case)",
      {
        subsection: { shape: "digits-suffix", wrappers: OPENER_INSIDE_ANOTHER },
      },
      [
        "levelValues: subsection has a wrapper mark with a letter, a digit or a space",
        "levelValues: subsection has a wrapper opening that begins another",
      ],
    ],
    [
      "an opening mark that begins another",
      {
        subsection: {
          shape: "digits",
          wrappers: [
            ["(", ")"],
            ["((", "))"],
          ],
        },
      },
      ["levelValues: subsection has a wrapper opening that begins another"],
    ],
    [
      "a closing mark that is a list separator",
      { subsection: { shape: "digits", wrappers: [["", ","]] } },
      ['levelValues: subsection has a wrapper mark "," that meets ","'],
    ],
    [
      "a mark that begins a term",
      { subsection: { shape: "digits", wrappers: [["§", ")"]] } },
      [
        'levelValues: subsection has a wrapper mark "§" that meets "§", "§.", "§-a", "§-ában", "§.-a", "§.-ában"',
      ],
    ],
    [
      "one wrapper on two levels, one of them read by no term",
      {
        subsection: { shape: "digits", wrappers: [["<", ">"]] },
        paragraph: { shape: "digits", wrappers: [["<", ">"]] },
      },
      [
        "levelValues: subsection and paragraph share a wrapper no term tells apart",
      ],
    ],
  ] as const)("refuses %s at load", (_name, levelValues, problems) => {
    expect(withWrappers(levelValues)).toEqual(
      expect.arrayContaining([...problems]),
    );
  });

  test("refuses a citation term the profile reads nothing by", () => {
    expect(
      provisionProfileProblems({
        ...HUNGARIAN_TERMS,
        citationTerms: { ...HUNGARIAN_TERMS.citationTerms, letter: "betű" },
      }),
    ).toContain(
      'citationTerms: the letter term "betű" is not one the profile reads',
    );
  });

  test("refuses a citation term with a period its term does not read", () => {
    expect(
      provisionProfileProblems({
        ...HUNGARIAN_TERMS,
        citationTerms: {
          ...HUNGARIAN_TERMS.citationTerms,
          subsection: "bekezdés.",
        },
      }),
    ).toContain(
      'citationTerms: the subsection term "bekezdés." is not one the profile reads',
    );
  });

  test("prints a citation term its period-bearing term reads, in that term's position", () => {
    const profile = readableProfile({
      ...HUNGARIAN_TERMS,
      subdivisionTerms: [
        { text: "bekezdés.", level: "subsection", position: "after-value" },
        ...HUNGARIAN_TERMS.subdivisionTerms.filter(
          ({ level }) => level !== "subsection",
        ),
      ],
    });
    const checked = checkProvisionPathWithProfile(profile, {
      unit: "section",
      section: 5,
      sectionSuffix: null,
      subsection: "2",
      letter: null,
      point: null,
    }).unwrap("the profile spells this path");
    const anchor = renderProvisionAnchor(profile, checked).unwrap();
    expect(readAnchorCitation(profile, { anchor, workIdentifier: "W" })).toBe(
      "5 § (2) bekezdés W",
    );
  });
});

/**
 * Marks a declaration may draw on: mostly usual ones, now and then one a
 * reader could misread (with letters or digits, separators, marks that
 * normalising changes, full-width look-alikes), so both loading and
 * refused declarations come up.
 */
const mark = (usual: readonly string[], hostile: readonly string[]) =>
  fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom(...usual) },
    { weight: 1, arbitrary: fc.constantFrom(...hostile) },
  );
const OPEN = mark(
  ["", "(", "[", "/", "<"],
  ["(1", "((", ",", "-", "§", " ", "a", "（", "‹"],
);
const CLOSE = mark(
  [")", "]", "/", ".", ".)", "./", ">"],
  ["))", ",", "1", "-", "\u037E", "）", "›"],
);

const wrappersArbitrary = fc.option(
  fc.uniqueArray(fc.tuple(OPEN, CLOSE), {
    minLength: 1,
    maxLength: 3,
    selector: ([open, close]) => `${open}|${close}`,
  }),
  { nil: undefined, freq: 2 },
);

const position = fc.constantFrom("before-value", "after-value");

/** A profile declaration drawn from the space the new fields open. */
const declarationArbitrary = fc
  .record({
    sectionPosition: position,
    subsectionPosition: position,
    letterPosition: position,
    pointPosition: position,
    // The profile's term and the citation term, each with or without a final
    // period: a term without one does not read one.
    sectionTerm: fc.constantFrom("§", "§."),
    sectionCitation: fc.constantFrom("§", "§."),
    subsectionTerm: fc.constantFrom("bekezdés", "bekezdés."),
    subsectionCitation: fc.constantFrom("bekezdés", "bekezdés."),
    subsection: wrappersArbitrary,
    letter: wrappersArbitrary,
    point: wrappersArbitrary,
    letterClosers: fc.option(fc.constant([")"]), { nil: undefined, freq: 2 }),
    // A numbered letter (`26)`), and point terms sharing the letter's stem.
    letterShape: fc.constantFrom("letters", "letters-or-digits"),
    pointTerm: fc.constantFrom("alpont", "pontja", "pont)"),
  })
  .map((drawn): JurisdictionProfile => ({
    ...HUNGARIAN_TERMS,
    citationTerms: {
      ...HUNGARIAN_TERMS.citationTerms,
      section: drawn.sectionCitation,
      subsection: drawn.subsectionCitation,
      point: drawn.pointTerm,
    },
    sectionTerms: [
      {
        text: drawn.sectionTerm,
        unit: "section",
        position: drawn.sectionPosition,
      },
    ],
    subdivisionTerms: [
      {
        text: drawn.subsectionTerm,
        level: "subsection",
        position: drawn.subsectionPosition,
      },
      { text: "pont", level: "letter", position: drawn.letterPosition },
      { text: drawn.pointTerm, level: "point", position: drawn.pointPosition },
    ],
    levelValues: {
      subsection: {
        shape: "digits-suffix",
        ...(drawn.subsection === undefined
          ? {}
          : { wrappers: drawn.subsection }),
      },
      letter: {
        shape: drawn.letterShape,
        ...(drawn.letter === undefined ? {} : { wrappers: drawn.letter }),
        ...(drawn.letterClosers === undefined
          ? {}
          : { closers: drawn.letterClosers }),
      },
      point: {
        shape: "letters",
        ...(drawn.point === undefined ? {} : { wrappers: drawn.point }),
      },
    },
    sectionNumberShapes: ["slash-capital"],
  }));

/** A path the generated profile may spell. */
const pathArbitrary = fc.record({
  unit: fc.constant("section" as const),
  section: fc.integer({ min: 1, max: 9999 }),
  sectionSuffix: fc.option(fc.constantFrom("A", "B"), { nil: null }),
  subsection: fc.option(
    fc
      .tuple(fc.integer({ min: 1, max: 99 }), fc.constantFrom("", "a"))
      .map(([number, suffix]) => `${String(number)}${suffix}`),
    { nil: null },
  ),
  letter: fc.option(fc.constantFrom("a", "b", "z", "26"), { nil: null }),
  point: fc.option(fc.constantFrom("a", "c"), { nil: null }),
});

/** The reviewed declaration: refused at load, tried first. */
const REVIEWED: JurisdictionProfile = {
  ...HUNGARIAN_TERMS,
  levelValues: {
    ...HUNGARIAN_TERMS.levelValues,
    subsection: { shape: "digits-suffix", wrappers: OPENER_INSIDE_ANOTHER },
  },
};

/**
 * A search aid, not the guarantee: generated declarations hunt for reader
 * faults across the space the new fields open. What a shipped profile is
 * held to is the round-trip self-check over its own concrete declaration
 * (`provision-profile-round-trip.test.ts`).
 */
describe("every profile that loads", () => {
  test("prints every path it can spell as a citation that reads back to the same path", async () => {
    let loaded = 0;
    let readBack = 0;
    await assertProperty(
      "prints every path it can spell as a citation that reads back to the same path",
      fc.property(declarationArbitrary, pathArbitrary, (declaration, path) => {
        if (provisionProfileProblems(declaration).length > 0) {
          // Refused at load: the reader never sees it.
          return;
        }
        loaded += 1;
        const profile = readableProfile(declaration);
        const checked = checkProvisionPathWithProfile(profile, path);
        if (checked.isErr()) {
          return;
        }
        const anchor = renderProvisionAnchor(profile, checked.value).unwrap(
          "the profile checked this path",
        );
        const printed = readAnchorCitation(profile, {
          anchor,
          workIdentifier: "W",
        });
        expect(printed).not.toBeNull();
        const citation = (printed ?? "").replace(/ W$/u, "");
        const again = resolveProvisionCitationWithProfile({
          text: `Ptk. ${citation}`,
          profile,
          citedOn: TODAY,
          context: "typed-citation",
        });
        readBack += 1;
        expect({
          citation,
          read: again.status === "resolved" ? again.anchor : again.status,
        }).toEqual({
          citation,
          read: anchor,
        });
      }),
      {
        numRuns: 800,
        // The reviewed declaration first: it must be refused at load.
        examples: [
          [
            REVIEWED,
            {
              unit: "section",
              section: 5,
              sectionSuffix: null,
              subsection: "12",
              letter: null,
              point: null,
            },
          ],
        ],
      },
    );
    expect(provisionProfileProblems(REVIEWED).length).toBeGreaterThan(0);
    expect(loaded).toBeGreaterThan(40);
    expect(readBack).toBeGreaterThan(40);
  });
});

describe("a term with a mark after a sign no value holds", () => {
  test("loads, and reads back every path printed with it", () => {
    // Printed with `§.-a`, every path's citation carries the `.` that closes
    // points, after the section sign.
    const printedWithIt = readableProfile({
      ...HUNGARIAN_TERMS,
      citationTerms: { ...HUNGARIAN_TERMS.citationTerms, section: "§.-a" },
    });
    const report = roundTripReport(printedWithIt, TODAY);
    expect(report.checked).toBeGreaterThan(100);
    expect(report.skipped.units).toEqual([]);
    // The bound every shipped profile meets: refusing most paths would
    // pass by reading little back.
    expect(
      report.skipped.refusedPaths.length /
        (report.checked + report.skipped.refusedPaths.length),
    ).toBeLessThanOrEqual(0.25);
    expect(report.failures.slice(0, 10)).toEqual([]);
  });
});

describe("the constructed Hungarian-style profile", () => {
  test("passes the round-trip self-check every shipped profile must pass", () => {
    const report = roundTripReport(HUNGARIAN_STYLE, TODAY);
    expect(report.checked).toBeGreaterThan(100);
    expect(report.skipped.units).toEqual([]);
    expect(
      report.skipped.refusedPaths.length /
        (report.checked + report.skipped.refusedPaths.length),
    ).toBeLessThanOrEqual(0.25);
    expect(report.failures.slice(0, 10)).toEqual([]);
  });
});

describe("the load checks for marks a reader would misread", () => {
  test("turn the `316/2` shorthand off where a level wraps a value in `/`", () => {
    const profile = readableProfile({
      ...HUNGARIAN_TERMS,
      levelValues: {
        ...HUNGARIAN_TERMS.levelValues,
        subsection: { shape: "digits-suffix" },
        letter: { shape: "letters-or-digits", wrappers: [["/", "/"]] },
      },
    });
    const resolution = resolveProvisionCitationWithProfile({
      text: "Ptk. 5. § /26/ pont",
      profile,
      citedOn: TODAY,
      context: "typed-citation",
    });
    expect(
      resolution.status === "resolved"
        ? { subsection: resolution.subsection, letter: resolution.letter }
        : resolution.status,
    ).toEqual({ subsection: null, letter: "26" });
  });

  test("refuse a letter opened by the slash of a section suffix", () => {
    const declaration = (section: "after-value" | "before-value") => ({
      ...HUNGARIAN_TERMS,
      sectionTerms: [
        { text: "§", unit: "section", position: section },
      ] as const,
      levelValues: {
        ...HUNGARIAN_TERMS.levelValues,
        letter: { shape: "letters", wrappers: [["/", ")"]] },
      } as const,
    });
    const problem =
      "levelValues: letter opens a letter with the slash of a section suffix";
    expect(provisionProfileProblems(declaration("before-value"))).toContain(
      problem,
    );
    // `1. § /a)`: the term stands between the number and the slash.
    expect(provisionProfileProblems(declaration("after-value"))).not.toContain(
      problem,
    );
  });

  test("refuse a mark the reader's normalisation changes", () => {
    expect(
      provisionProfileProblems({
        ...HUNGARIAN_TERMS,
        levelValues: {
          ...HUNGARIAN_TERMS.levelValues,
          subsection: { shape: "digits-suffix", wrappers: [["(", ";"]] },
        },
      }),
    ).toContain(
      "levelValues: subsection has a mark the reader's normalisation changes",
    );
  });

  test("refuse a subdivision term that begins one of another level", () => {
    expect(
      provisionProfileProblems({
        ...HUNGARIAN_TERMS,
        levelValues: {
          ...HUNGARIAN_TERMS.levelValues,
          letter: { shape: "letters" },
          point: { shape: "letters" },
        },
        citationTerms: { ...HUNGARIAN_TERMS.citationTerms, point: "pontx" },
        subdivisionTerms: [
          ...HUNGARIAN_TERMS.subdivisionTerms.filter(
            ({ level }) => level !== "point",
          ),
          { text: "pontx", level: "point", position: "after-value" },
        ],
      }),
    ).toContain('subdivisionTerms: "pont" (letter) begins "pontx" (point)');
  });

  test("refuse a term that holds a mark of its profile", () => {
    expect(
      provisionProfileProblems({
        ...HUNGARIAN_TERMS,
        citationTerms: { ...HUNGARIAN_TERMS.citationTerms, point: "pont)" },
        subdivisionTerms: [
          ...HUNGARIAN_TERMS.subdivisionTerms.filter(
            ({ level }) => level !== "point",
          ),
          { text: "pont)", level: "point", position: "after-value" },
        ],
      }),
    ).toContain('levelValues: the term "pont)" holds letter\'s mark ")"');
  });

  test("refuse a mark after a letter outside the basic plane", () => {
    // `𐐀` is two UTF-16 units; the check reads the whole code point.
    expect(
      provisionProfileProblems({
        ...HUNGARIAN_TERMS,
        citationTerms: { ...HUNGARIAN_TERMS.citationTerms, point: "pont𐐀)" },
        subdivisionTerms: [
          ...HUNGARIAN_TERMS.subdivisionTerms.filter(
            ({ level }) => level !== "point",
          ),
          { text: "pont𐐀)", level: "point", position: "after-value" },
        ],
      }),
    ).toContain('levelValues: the term "pont𐐀)" holds letter\'s mark ")"');
  });
});
