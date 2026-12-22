/**
 * The decision grammar's levels printed after their values, with required
 * marks, and an act standing before its chain, on a constructed
 * Hungarian-style spec with constructed citations. No shipped grammar
 * states these fields; the Czech and Slovak grammars read as before (the
 * frozen reader tests).
 */
import { describe, expect, test } from "bun:test";

import type { ProvisionReference } from "@stll/legal-ast/provision-reference";
import { MAGYAR_KOZLONY_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";

import { createProvisionCitationGrammar } from "./provision-citation-grammars";

const POINT_MARKS = [
  ["", ")"],
  ["", ".)"],
  ["", "/"],
  ["", "./"],
  ["", "."],
] as const;

const SPEC: Parameters<typeof createProvisionCitationGrammar<"HUN">>[0] = {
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
  articles: ["a", "az"],
  anchors: MAGYAR_KOZLONY_ANCHORS,
  connectors: [
    ",",
    String.raw`és(?=\s)`,
    String.raw`vagy(?=\s)`,
    String.raw`illetve(?=\s)`,
    String.raw`valamint(?=\s)`,
  ],
  ordinals: ["első", "második", "harmadik", "utolsó"],
  modifiers: [
    String.raw`új(?=\s)`,
    String.raw`hatályos(?=\s)`,
    String.raw`\d{4}\.\s*(?:január|február|március|április|május|június|július|augusztus|szeptember|október|november|december)\s+\d{1,2}-t[óő]l(?=\s)`,
  ],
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
};

const grammar = createProvisionCitationGrammar(SPEC);

/** A path, outermost level first, after what names its act. */
const pathOf = (reference: ProvisionReference, act: string) =>
  [
    act,
    String(reference.section),
    reference.subsection,
    reference.letter,
    reference.point,
  ]
    .filter((part) => part !== null)
    .join(" ");

/** What the grammar locates in a text: each path, outermost level first. */
const located = (text: string, read = grammar) =>
  read
    .locateAbbreviatedProvisions(text)
    .map(({ abbreviation, reference }) =>
      pathOf(reference, abbreviation.canonicalAbbreviation),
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
    // A deeper level past a colon, a semicolon or a line break.
    "Ptk. 5. § (1) bekezdés: a) pontja",
    "Ptk. 5. § (1) bekezdés; a) pontja",
    // A range printed with a minus sign.
    "Ptk. 5. § (1)\u2212(3) bekezdése",
    // A coordinated wrapped value without its own term.
    "Ptk. 5. § (1) bekezdés és (3)",
    // A deeper level standing before the act and its chain.
    "a) pontja a Ptk. 5. § (1) bekezdés",
  ])("refuses %s, whose neighbour is a level it did not read", (text) => {
    expect(located(text)).toEqual([]);
  });

  test("reads a deeper level past a line break as the deeper path", () => {
    // Between levels a line break is whitespace, as a wrapped line is.
    expect(located("Ptk. 5. § (1) bekezdés\na) pontja")).toEqual([
      "Ptk. 5 1 a",
    ]);
  });

  test("binds a citation an ordinary word ends, whatever follows later", () => {
    // `alapján` ends the first citation; the second names no act, so it
    // stays unresolved.
    expect(
      located(
        "a Ptk. 5. § (1) bekezdése alapján a (2) bekezdésben foglalt feltétel",
      ),
    ).toEqual(["Ptk. 5 1"]);
    expect(located("a Ptk. 5. § (1) bekezdése a bíróság szerint")).toEqual([
      "Ptk. 5 1",
    ]);
  });

  test("binds two citations of two acts side by side", () => {
    expect(located("a Btk. 5. §-a és a Ptk. 6. §-a szerint")).toEqual([
      "Btk. 5",
      "Ptk. 6",
    ]);
  });

  test.each([
    // An inflection written after a term, then a deeper level.
    "Ptk. 5. § (1) bekezdés-ének a) pontja",
    // A value with a slash sub-point, or in a form no level states.
    "Ptk. 5. § (1) bekezdés b/2) pontja",
    "Ptk. 5. § 31/a. pont szerinti",
    "Ptk. 5. § G ) pontjának",
    // Stray marks around a value.
    "Ptk. 5. § / /2/ bekezdése",
  ])("refuses %s, whose neighbour is a level in a loose form", (text) => {
    expect(located(text)).toEqual([]);
  });

  test.each([
    // A modifier or an article between a level and the next value.
    "Ptk. 5. § új (5) bekezdésének",
    "Ptk. 5. § 2023. január 1-től hatályos (5) bekezdésében",
    "Ptk. 5. §-a (1) bekezdésében az a/ pontjára",
    "Ptk. 5. §-ában az (1) bekezdése alapján",
  ])("refuses %s rather than read the provision above it", (text) => {
    expect(located(text)).toEqual([]);
  });

  test.each([
    // A deeper level later in the clause, past an ordinary word, an
    // unlisted modifier, a bracketed title or an article after a comma.
    "Ptk. 5. § (1) bekezdés szerinti a) pontja",
    "Ptk. 5. § módosított (1) bekezdése",
    "Ptk. 5. § [Cím] (1) bekezdése",
    "Ptk. 5. § (1) bekezdés, az a) pontja",
    // A level term before the act, past an unrelated section on its line.
    "9. § alapján: a) pontja a Ptk. 5. § (1) bekezdés",
  ])("refuses %s, whose clause cites a level it did not read", (text) => {
    expect(located(text)).toEqual([]);
  });

  test.each([
    // A level as deep as the chain's, or a section, starts another
    // citation; one after a sentence end or another act is not this one's.
    ["a Ptk. 5. § (1) bekezdése és a (3) bekezdése szerint", ["Ptk. 5 1"]],
    ["a Ptk. 5. §-a és a 6. § (2) bekezdése szerint", ["Ptk. 5"]],
    ["a Ptk. 5. §-a szerint. A (2) bekezdés szerint", ["Ptk. 5"]],
    ["a Ptk. 5. §-a és a Btk. 6. § (2) bekezdése", ["Ptk. 5", "Btk. 6 2"]],
  ])("binds %s", (text, expected) => {
    expect(located(text)).toEqual(expected);
  });

  test.each([
    // A deeper value in words, in another level's form, in capitals, or
    // with an article before its term.
    "Ptk. 5. § első bekezdése",
    "Ptk. 5. § (1) bekezdés első pontja",
    "Ptk. 5. § (1) bekezdés szerinti 1) pontja",
    "Ptk. 5. § (1) bekezdés szerinti A) pontja",
    "Ptk. 5. § (1) bekezdés szerinti b) az pontja",
    // A single line break inside the sentence.
    "Ptk. 5. § (1) bekezdése szerint\na) pontja",
    // A same-depth term without a value names the level already read.
    "Ptk. 5. § (1) bekezdése szerint ugyanezen bekezdés első pontja",
    // A long remark between a value in words and its term.
    "Ptk. 5. § szerint első [Az érdemi döntés korlátai] bekezdése",
  ])("refuses %s, whose clause cites a deeper level", (text) => {
    expect(located(text)).toEqual([]);
  });

  test.each([
    // An act or a section inside a remark does not end the clause.
    "Ptk. 5. § (a Btk. 10. §-ra tekintettel) (1) bekezdése",
    "Ptk. 5. § „Btk. 10. §” (1) bekezdése",
    // A remark ending in a short word.
    "Ptk. 5. § (a Btk. 10. §-ra is) (1) bekezdése",
  ])("never reads %s as the section", (text) => {
    expect(located(text)).not.toContain("Ptk. 5");
  });

  test.each([
    // Another act's section, its act glued to the value, ends the clause.
    [
      "Btk. 51. § (1) bekezdés, 52. §., Btk.83.§ (1) bekezdés",
      ["Btk. 51 1", "Btk. 52", "Btk. 83 1"],
    ],
    // A sentence's end or a paragraph break ends the clause.
    ["a Ptk. 5. §-a szerint.\nA (2) bekezdés szerint", ["Ptk. 5"]],
    ["a Ptk. 5. §-a szerint\n\n(2) bekezdés", ["Ptk. 5"]],
  ])("binds %s", (text, expected) => {
    expect(located(text)).toEqual(expected);
  });

  test.each([
    // A short word closing a sentence is a word, not a value.
    ["a Ptk. 5. § (1) bekezdése is. A bíróság", ["Ptk. 5 1"]],
    // A sentence end, an abbreviation or a word ending like a term before
    // the act is no level.
    ["lehetőség. A Ptk. 5. § (1) bekezdése szerint", ["Ptk. 5 1"]],
    ["3 rb. a Btk. 5. §-a szerint", ["Btk. 5"]],
    ["az időpontja a Ptk. 5. §-a szerint", ["Ptk. 5"]],
    // After a connector an article starts a citation of its own.
    ["a Ptk. 5. § (1) bekezdése és a 6. § (2) bekezdése alapján", ["Ptk. 5 1"]],
    // An inflection and then a word.
    ["a Ptk. 5. § -ra alapított", ["Ptk. 5"]],
    // Items of a list, each after a dash on its own line.
    [
      "Btk. 5. § (1) bekezdés,\n-\tBtk. 6. §,\n-\tPtk. 7. § (2) bekezdés",
      ["Btk. 5 1", "Btk. 6", "Ptk. 7 2"],
    ],
    // An act's number after the chain is no value wrapped in a slash.
    ["Ptk. 5. § (1) bekezdés, 44/2004. (XII. 20.) rendelet", ["Ptk. 5 1"]],
  ])("binds %s", (text, expected) => {
    expect(located(text)).toEqual(expected);
  });

  test.each([
    // A citation of another act, with its own section, before the act.
    ["Btk. 85. § (1)-(3) bekezdése, Ptk. 6. §-a szerint", ["Ptk. 6"]],
    ["Btk. 5. § (2) bekezdés b), Btk. 6. § (7) bekezdés", ["Btk. 6 7"]],
    // A level on the line above.
    ["(2) bekezdése\nA Ptk. 5. §-a szerint", ["Ptk. 5"]],
    ["(PK 479)\nA Ptk. 200. § (2) bekezdése szerint", ["Ptk. 200 2"]],
  ])("binds %s past a level that is not its own", (text, expected) => {
    expect(located(text)).toEqual(expected);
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

type Printed = { text: string; path: string; depth: number };

/** Every path the grammar prints from a section down, as text and as its located form. */
const printedPaths = (): Printed[] => {
  const paths: Printed[] = [];
  for (const section of ["5", "316"]) {
    const base = {
      depth: 0,
      text: `Ptk. ${section}. §`,
      path: `Ptk. ${section}`,
    };
    paths.push(base);
    let deeper = base;
    for (const { term, value, wrappers } of DEEPER) {
      const [[open, close]] = wrappers;
      deeper = {
        depth: deeper.depth + 1,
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
  const level = DEEPER[printed.depth];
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

describe("what both entry points read", () => {
  // The locator and the label reader accept a chain through one check, so
  // the same text reads the same through both, or is refused by both.
  test.each([
    ["5. § (1) bekezdés a) pontja", ["5 1 a"]],
    ["5. § (1) bekezdése alapján a (2) bekezdésben", ["5 1"]],
    ["6. §-a szerint", ["6"]],
    ["5. § (1) bekezdés: a) pontja", []],
    ["5. § [Cím] (1) bekezdése", []],
    ["5. § (1) bekezdés szerinti a) pontja", []],
    ["5. § (1) és (2) bekezdés, a) pontja", []],
  ])("%s", (text, expected) => {
    expect(
      grammar
        .readLabelProvisions(text)
        .map((reference) => pathOf(reference, "")),
    ).toEqual(expected.map((path) => ` ${path}`));
    expect(located(`a Ptk. ${text}`)).toEqual(
      expected.map((path) => `Ptk. ${path}`),
    );
  });
});

describe("the grammar's own limits", () => {
  test("an empty connector list coordinates nothing", () => {
    const uncoordinated = createProvisionCitationGrammar({
      ...SPEC,
      connectors: [],
    });
    expect(located("Ptk. 5. 6. §", uncoordinated)).toEqual([]);
    expect(located("Ptk. 6. §", uncoordinated)).toEqual(["Ptk. 6"]);
  });

  test.each([
    // A wrapper does not change which letters a value may be.
    "Ptk. 5. § (1) bekezdés A) pontja",
    "Ptk. 5. § A) pontja",
  ])("never reads %s as a lower-case point", (text) => {
    expect(located(text)).toEqual([]);
  });

  test("a deeper level after a list is refused, a shallower one is read", () => {
    expect(located("Ptk. 5. § (1) és (2) bekezdés, a) pontja")).toEqual([]);
    expect(located("Ptk. 5. § (1) és (2) bekezdés, 6. §")).toEqual([
      "Ptk. 5 1",
      "Ptk. 5 2",
      "Ptk. 6",
    ]);
  });

  test("two joined acts bind neither, however long the gap after them", () => {
    expect(located(`Ptk. és Btk.${" ".repeat(150)}5. §`)).toEqual([]);
    expect(located("Ptk. és Btk. 5. §")).toEqual([]);
  });
});
