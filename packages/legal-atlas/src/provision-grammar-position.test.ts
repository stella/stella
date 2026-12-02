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
    // A deeper level after a list names something no single value holds.
    "Ptk. 5. § (1) és (2) bekezdés a) pontja",
  ])("reads no provision of %s narrower than it names", (text) => {
    expect(located(text).filter((path) => path.split(" ").length > 2)).toEqual(
      [],
    );
  });
});
