/**
 * The decision grammar's levels printed after their values, with required
 * marks, and an act standing before its chain, on a constructed
 * Hungarian-style spec with constructed citations. No shipped grammar
 * states these fields; the Czech and Slovak grammars read as before (the
 * frozen reader tests).
 */
import { describe, expect, test } from "bun:test";

import { MAGYAR_KOZLONY_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";

import { createProvisionCitationGrammar } from "./provision-citation-grammars";

const POINT_MARKS = [
  ["", ")"],
  ["", ".)"],
  ["", "/"],
  ["", "./"],
  ["", "."],
] as const;

const grammar = createProvisionCitationGrammar({
  abbreviations: [
    {
      canonicalAbbreviation: "Ptk.",
      eli: "ptk",
      patternSource: String.raw`Ptk\.`,
    },
    {
      canonicalAbbreviation: "Btk.",
      eli: "btk",
      patternSource: String.raw`Btk\.`,
    },
  ],
  actPosition: "before-chain",
  anchors: MAGYAR_KOZLONY_ANCHORS,
  connectors: [",", String.raw`és(?=\s)`, String.raw`vagy(?=\s)`],
  gazette: {
    eli: () => "act",
    identifier: () => "act",
    source: String.raw`(?<number>\d{1,4})\/(?<year>\d{4})`,
  },
  jurisdiction: "HUN",
  levels: [
    {
      key: "section",
      marker: String.raw`§(?:-a|-ában)?\.?`,
      value: String.raw`\d{1,4}`,
      position: "after-value",
    },
    {
      key: "subsection",
      marker: String.raw`bekezdés(?:e|ében)?`,
      value: String.raw`\d{1,3}`,
      position: "after-value",
      wrappers: [
        ["(", ")"],
        ["/", "/"],
        ["[", "]"],
      ],
    },
    {
      key: "letter",
      marker: String.raw`pont(?:ja|jában)?`,
      value: "[a-z]",
      position: "after-value",
      wrappers: POINT_MARKS,
      wrapperOnLastOnly: true,
    },
    {
      key: "point",
      marker: String.raw`alpont(?:ja)?`,
      value: "[a-z]{1,2}",
      position: "after-value",
      wrappers: POINT_MARKS,
      wrapperOnLastOnly: true,
    },
  ],
  unit: "section",
});

/** What the grammar locates in a text: each path, outermost level first. */
const located = (text: string) =>
  grammar
    .locateAbbreviatedProvisions(text)
    .map(({ abbreviation, reference }) =>
      [
        abbreviation.canonicalAbbreviation,
        String(reference.section),
        reference.subsection,
        reference.letter,
        reference.point,
      ]
        .filter((part) => part !== null)
        .join(" "),
    );

describe("an act standing before its chain", () => {
  test.each([
    ["A Ptk. 366. §-a szerint", ["Ptk. 366"]],
    ["a Ptk. 6. § (2) bekezdése", ["Ptk. 6 2"]],
    // No space between the act and the chain.
    ["Ptk.24.§. szerint", ["Ptk. 24"]],
  ])("binds %s", (text, expected) => {
    expect(located(text)).toEqual(expected);
  });

  test.each([
    // A line or a paragraph break between them.
    "A Ptk.\n366. §-a szerint",
    "A Ptk.\n\n366. §-a szerint",
    // Two acts joined before one chain: which one it cites cannot be told.
    "a Ptk. és Btk. 5. §-a",
    "a Ptk., Btk. 5. §-a",
    // A word or a suffix between them: the act does not stand before it.
    "a Btk.-nak a 365. §-a",
    "a Ptk. szerint a 365. §-a",
    // No act at all.
    "a 365. §-a",
  ])("binds nothing in %s", (text) => {
    expect(located(text)).toEqual([]);
  });
});

describe("values printed before one marker", () => {
  test.each([
    ["Ptk. 41. vagy 56. §-a", ["Ptk. 41", "Ptk. 56"]],
    ["Ptk. 5. § (1) és (3) bekezdése", ["Ptk. 5 1", "Ptk. 5 3"]],
    // Points: the marks on the last value only.
    [
      "Ptk. 256. § (1) bekezdés b, c és d. pontjában",
      ["Ptk. 256 1 b", "Ptk. 256 1 c", "Ptk. 256 1 d"],
    ],
    ["Ptk. 3. § (1) bekezdés c) pont ca) alpontja", ["Ptk. 3 1 c ca"]],
    // Coordinated after the act: a second element of the same section.
    ["Ptk. 5. § (2) bekezdése, (4) bekezdése", ["Ptk. 5 2", "Ptk. 5 4"]],
  ])("reads %s as one provision each", (text, expected) => {
    expect(located(text)).toEqual(expected);
  });

  test.each([
    // Subsections carry their marks on every value.
    "Ptk. 5. § 1 és (3) bekezdése",
    // A bare `a` the point's marks do not allow (the article of `a pontja`):
    // the point is named but unread, so the subsection is not given instead.
    "Ptk. 6. § (2) bekezdés a pontja",
    "Ptk. 5. § (1) és (2) bekezdés a pontja",
    // A deeper level after a list names something no single value holds.
    "Ptk. 5. § (1) és (2) bekezdés a) pontja",
    // A range is not expanded, and its ends are not read as the citation.
    "Ptk. 5. § (1) bekezdés a–c) pontja",
    "Ptk. 5. § (1)-(3) bekezdése",
    // A deeper level after a list of letters, in a form it does not allow.
    "Ptk. 5. § a) és b) pont ba alpontja",
  ])("refuses %s rather than read a wider provision", (text) => {
    // Nothing is located: a test must not drop the case it should catch.
    expect(located(text)).toEqual([]);
  });

  test.each([
    // Lists at two levels at once: refused, a recall loss kept on purpose.
    "Ptk. 5. § (1) és (2) bekezdés a) és b) pontja",
  ])("refuses nested lists in %s", (text) => {
    expect(located(text)).toEqual([]);
  });
});

/** The deeper levels a path printed by the grammar may gain, in order. */
const DEEPER = [
  {
    key: "subsection",
    term: "bekezdés",
    value: "12",
    other: "13",
    wrappers: [
      ["(", ")"],
      ["/", "/"],
      ["[", "]"],
    ],
  },
  {
    key: "letter",
    term: "pont",
    value: "b",
    other: "c",
    wrappers: POINT_MARKS,
  },
  {
    key: "point",
    term: "alpont",
    value: "ba",
    other: "bc",
    wrappers: POINT_MARKS,
  },
] as const;

type Printed = { text: string; path: string };

/** Every path the grammar prints from a section down, as text and as its located form. */
const printedPaths = (): Printed[] => {
  const paths: Printed[] = [];
  for (const section of ["5", "316"]) {
    const base = { text: `Ptk. ${section}. §`, path: `Ptk. ${section}` };
    paths.push(base);
    let deeper = base;
    for (const { term, value, wrappers } of DEEPER) {
      const [[open, close]] = wrappers;
      deeper = {
        text: `${deeper.text} ${open}${value}${close} ${term}`,
        path: `${deeper.path} ${value}`,
      };
      paths.push(deeper);
    }
  }
  return paths;
};

/**
 * One deeper element after a printed path, in each form the grammar may
 * print it and in forms it may not: each wrapper, bare, wrongly wrapped,
 * and a range.
 */
const deeperForms = (printed: Printed) => {
  const depth = printed.path.split(" ").length - 2;
  const level = DEEPER[depth];
  if (level === undefined) {
    return [];
  }
  const { term, value, other, wrappers } = level;
  const [[firstOpen, firstClose]] = wrappers;
  return [
    ...wrappers.map(([open, close]) => `${open}${value}${close}`),
    value,
    `${firstOpen}${value}`,
    `${value}${firstClose}${firstClose}`,
    `${firstOpen}${value}–${other}${firstClose}`,
    `${value}–${other}${firstClose}`,
  ].map((element) => ({
    text: `${printed.text} ${element} ${term}`,
    parent: printed.path,
    deeper: `${printed.path} ${value}`,
  }));
};

describe("a printed path with one deeper element after it", () => {
  const cases = printedPaths().flatMap(deeperForms);

  test("covers every printed path and every form", () => {
    expect(cases.length).toBeGreaterThan(40);
  });

  test.each(cases)(
    "$text is refused or read as the deeper path, never the parent",
    ({ text, parent, deeper }) => {
      const read = located(text);
      expect(read).not.toContain(parent);
      expect([[], [deeper]]).toContainEqual(read);
    },
  );
});
