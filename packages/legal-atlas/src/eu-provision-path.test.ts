/**
 * The EU provision path: its conventions, its anchors beside the ones EU
 * citations have always had, and its stored form beside national paths.
 */
import { panic, type Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  EU_ARTICLE_DIGITS,
  EU_SUBDIVISION_DIGITS,
  euProvisionAnchor,
  parseEuProvisionAnchor,
} from "./eu-provision-citations";
import {
  checkEuSelection,
  euPathAnchor,
  type EuSelectionData,
  MAX_ARTICLE_SUFFIX,
  MAX_EU_ANCHOR_LENGTH,
  MAX_EU_ANCHOR_SEGMENTS,
  MAX_EU_LABEL_LENGTH,
  MAX_EU_PATH_DEPTH,
  MAX_NESTED_POINTS,
  MAX_POINT_LETTERS,
  MAX_SUBDIVISION_SUFFIX,
  parseEuPathAnchor,
} from "./eu-provision-path";
import {
  decodeEuSelectionWire,
  decodeProvisionSelectionWire,
  encodeEuSelectionWire,
  encodeProvisionSelectionWire,
  MAX_STORED_SELECTION_BYTES,
} from "./provision-path-schema";

const selection = (
  root: EuSelectionData["root"],
  label: string,
  children: EuSelectionData["children"] = [],
  sentence: string | null = null,
): EuSelectionData => ({ root, label, children, sentence, openEnded: false });

/** The value of a result a test expects to succeed. */
const valueOf = <T, E>(result: Result<T, E>): T =>
  result.isOk()
    ? result.value
    : panic(`expected a value: ${JSON.stringify(result.error)}`);

/** The error of a result a test expects to fail. */
const errorOf = <T, E>(result: Result<T, E>): E | "accepted" =>
  result.isErr() ? result.error : "accepted";

const anchorOf = (input: EuSelectionData) => valueOf(euPathAnchor(input));

describe("the conventions decided for every EU path", () => {
  test("a letter under a numbered point is a point nested in it", () => {
    // Regulation 1408/71, Article 14, point 1, letter (a).
    const path = selection("article", "14", [
      { level: "point", label: "1" },
      { level: "point", label: "a" },
    ]);
    expect(anchorOf(path)).toBe("art_14-num_1-pt_a");
    // Its parent's anchor is a prefix of it.
    expect(
      anchorOf(selection("article", "14", [{ level: "point", label: "1" }])),
    ).toBe("art_14-num_1");
    // The old parser reads it as nothing, never as paragraph 1, point a.
    expect(parseEuProvisionAnchor("art_14-num_1-pt_a")).toBeNull();
  });

  test("an article's suffix is part of its label", () => {
    expect(anchorOf(selection("article", "369za"))).toBe("art_369za");
    expect(valueOf(parseEuPathAnchor("art_369za"))).toEqual(
      selection("article", "369za"),
    );
    expect(parseEuProvisionAnchor("art_369za")).toBeNull();
  });

  test("an annex keeps the label it is printed with", () => {
    expect(anchorOf(selection("annex", "IV"))).toBe("anx_IV");
    expect(anchorOf(selection("annex", "IA"))).toBe("anx_IA");
    // `IV` is not turned into a number, and `iv` is another label.
    expect(anchorOf(selection("annex", "iv"))).toBe("anx_iv");
    expect(anchorOf(selection("annex", "4"))).toBe("anx_4");
  });

  test("an annex printed without a label is refused alike by every writer", () => {
    const anonymous = selection("annex", "");
    expect(euPathAnchor(anonymous).isErr()).toBe(true);
    expect(errorOf(checkEuSelection(anonymous))).toEqual({
      reason: "anonymous-annex",
    });
    expect(errorOf(encodeEuSelectionWire(anonymous))).toEqual({
      reason: "unencodable",
      problem: { reason: "anonymous-annex" },
    });
  });
});

describe("the closed table", () => {
  test.each([
    [
      "a recital holds no paragraph",
      selection("recital", "3", [{ level: "paragraph", label: "1" }]),
      "step",
    ],
    [
      "an article holds no table",
      selection("article", "3", [{ level: "table", label: "1" }]),
      "step",
    ],
    [
      "a section holds no part",
      selection("annex", "I", [
        { level: "section", label: "1" },
        { level: "part", label: "A" },
      ]),
      "step",
    ],
    [
      "a point is no paragraph's number",
      selection("article", "3", [{ level: "paragraph", label: "a" }]),
      "label",
    ],
    [
      "five points nested is more than any act prints",
      selection(
        "article",
        "3",
        ["1", "a", "i", "aa", "b"].map((label) => ({
          level: "point" as const,
          label,
        })),
      ),
      "nesting",
    ],
    [
      "a label with the anchor's separator",
      selection("annex", "I-A"),
      "unsupported-label",
    ],
  ])("%s", (_name, input, reason) => {
    const problem = errorOf(checkEuSelection(input));
    const read: string = problem === "accepted" ? problem : problem.reason;
    expect(read).toBe(reason);
    expect(encodeEuSelectionWire(input).isErr()).toBe(true);
    expect(euPathAnchor(input).isErr()).toBe(true);
  });
});

describe("anchors EU citations have always had", () => {
  test.each([
    {
      section: 5,
      sectionSuffix: null,
      subsection: null,
      letter: null,
      point: null,
    },
    {
      section: 5,
      sectionSuffix: "a",
      subsection: "1",
      letter: null,
      point: null,
    },
    {
      section: 5,
      sectionSuffix: null,
      subsection: "1",
      letter: "a",
      point: null,
    },
    {
      section: 5,
      sectionSuffix: null,
      subsection: "1",
      letter: "a",
      point: "2",
    },
    {
      section: 5,
      sectionSuffix: null,
      subsection: null,
      letter: null,
      point: "2",
    },
  ])("print unchanged: %o", (parts) => {
    const reference = {
      ...parts,
      unit: "article" as const,
      sentence: null,
      openEnded: false,
    };
    const anchor = euProvisionAnchor(reference);
    expect(anchorOf(valueOf(parseEuPathAnchor(anchor)))).toBe(anchor);
  });
});

describe("the stored form", () => {
  const path = selection(
    "annex",
    "II",
    [
      { level: "part", label: "A" },
      { level: "point", label: "3" },
    ],
    "2",
  );

  test("reads back to the same bytes", () => {
    const stored = valueOf(encodeEuSelectionWire(path));
    expect(stored).toBe(
      '{"version":1,"kind":"eu-path","selection":{"root":"annex","label":"II","children":[{"level":"part","label":"A"},{"level":"point","label":"3"}],"sentence":"2","openEnded":false}}',
    );
    expect(valueOf(decodeEuSelectionWire(stored))).toEqual(path);
  });

  test("is an unknown variant to the national reader, and the national form to it", () => {
    const stored = valueOf(encodeEuSelectionWire(path));
    expect(errorOf(decodeProvisionSelectionWire(stored))).toEqual({
      reason: "unknown-variant",
      version: 1,
      kind: "eu-path",
    });
    const national = valueOf(
      encodeProvisionSelectionWire({
        unit: "section",
        section: 5,
        sectionSuffix: null,
        subsection: null,
        letter: null,
        point: null,
        sentence: null,
        openEnded: false,
      }),
    );
    expect(errorOf(decodeEuSelectionWire(national))).toEqual({
      reason: "unknown-variant",
      version: 1,
      kind: "section-path",
    });
  });

  test("refuses bytes that are not its canonical encoding", () => {
    const stored = valueOf(encodeEuSelectionWire(path));
    const reordered = stored.replace(
      '"sentence":"2","openEnded":false',
      '"openEnded":false,"sentence":"2"',
    );
    expect(errorOf(decodeEuSelectionWire(reordered))).toEqual({
      reason: "malformed",
      problem: { reason: "not-canonical-bytes" },
    });
  });
});

/** The anchor segment of each level, as the printer writes it. */
const SEGMENT: Readonly<Record<string, string>> = {
  article: "art",
  recital: "rec",
  annex: "anx",
  appendix: "apx",
  part: "prt",
  title: "tit",
  chapter: "chp",
  section: "sec",
  table: "tbl",
  paragraph: "par",
  subparagraph: "sub",
  indent: "ind",
};

/** The anchor text a selection would print, written without the printer. */
const anchorText = (input: EuSelectionData): string =>
  [
    `${SEGMENT[input.root] ?? ""}_${input.label}`,
    ...input.children.map(({ level, label }) =>
      level === "point"
        ? `${/^\d+(?:\.\d+)*$/u.test(label) ? "num" : "pt"}_${label}`
        : `${SEGMENT[level] ?? ""}_${label}`,
    ),
    ...(input.sentence === null ? [] : [`sen_${input.sentence}`]),
  ].join("-");

/** The stored bytes a selection would have, written without the encoder. */
const bytesOf = (input: EuSelectionData): string =>
  JSON.stringify({
    version: 1,
    kind: "eu-path",
    selection: {
      root: input.root,
      label: input.label,
      children: input.children,
      sentence: input.sentence,
      openEnded: input.openEnded,
    },
  });

/**
 * The bounds as specified, written out here rather than read from the
 * code, so a bound moved by one in the code fails below.
 */
const SPECIFIED = {
  depth: 8,
  nestedPoints: 4,
  labelLength: 16,
  articleDigits: 5,
  articleSuffix: 3,
  subdivisionDigits: 4,
  subdivisionSuffix: 2,
  pointLetters: 4,
  anchorSegments: 10,
  anchorLength: 197,
  storedBytes: 8192,
} as const;

const nine = (count: number) => "9".repeat(count);
/** A dotted point label of `length` characters (`1.1.1.1.1.1.1.11`). */
const dotted = (length: number) =>
  `${"1.".repeat(Math.floor((length - 2) / 2))}${"1".repeat(length - 2 * Math.floor((length - 2) / 2))}`;
const one = (count: number) => `1${"0".repeat(count)}`;
const letters = (count: number) => "abcdefgh".slice(0, count);

const deepest = (extra: number): EuSelectionData["children"] => [
  { level: "part", label: "A" },
  { level: "title", label: "II" },
  { level: "chapter", label: "1" },
  { level: "section", label: "2" },
  { level: "article", label: "1" },
  { level: "paragraph", label: "1" },
  ...["a", "i", "aa", "b", "c"].slice(0, extra).map((label) => ({
    level: "point" as const,
    label,
  })),
];

const pointsNested = (count: number): EuSelectionData["children"] =>
  ["1", "a", "i", "aa", "b", "c"]
    .slice(0, count)
    .map((label) => ({ level: "point" as const, label }));

/** The reason a refusal names, or `accepted`. */
const reasonOf = (problem: "accepted" | { reason: string }): string =>
  problem === "accepted" ? problem : problem.reason;

const encodeReason = (input: EuSelectionData): string => {
  const problem = errorOf(encodeEuSelectionWire(input));
  return reasonOf(problem === "accepted" ? problem : problem.problem);
};

const decodeReason = (raw: string): string => {
  const problem = errorOf(decodeEuSelectionWire(raw));
  if (problem === "accepted" || problem.reason !== "malformed") {
    return reasonOf(problem);
  }
  return problem.problem.reason;
};

/**
 * Each bound: the value at it, which reads back, and one past it, which
 * the check, the printer, the encoder, the decoder and the anchor parser
 * refuse with the same reason. A bound moved by one fails one of them.
 */
const BOUNDS: readonly [
  name: string,
  atBound: EuSelectionData,
  pastBound: EuSelectionData,
  reason: string,
][] = [
  [
    "levels below a root",
    selection("annex", "I", deepest(SPECIFIED.depth - 6)),
    selection("annex", "I", deepest(SPECIFIED.depth - 5)),
    "schema",
  ],
  [
    "points nested",
    selection("article", "1", pointsNested(SPECIFIED.nestedPoints)),
    selection("article", "1", pointsNested(SPECIFIED.nestedPoints + 1)),
    "nesting",
  ],
  [
    "points nested past another level",
    selection("article", "1", pointsNested(SPECIFIED.nestedPoints)),
    selection("article", "1", [
      ...pointsNested(SPECIFIED.nestedPoints),
      { level: "subparagraph", label: "1" },
      { level: "point", label: "b" },
    ]),
    "nesting",
  ],
  [
    "a label's length",
    selection("annex", "A".repeat(SPECIFIED.labelLength)),
    selection("annex", "A".repeat(SPECIFIED.labelLength + 1)),
    "schema",
  ],
  [
    "an article's digits",
    selection("article", nine(SPECIFIED.articleDigits)),
    selection("article", one(SPECIFIED.articleDigits)),
    "label",
  ],
  [
    "an article's suffix",
    selection("article", `1${letters(SPECIFIED.articleSuffix)}`),
    selection("article", `1${letters(SPECIFIED.articleSuffix + 1)}`),
    "label",
  ],
  [
    "a paragraph's digits",
    selection("article", "1", [
      { level: "paragraph", label: nine(SPECIFIED.subdivisionDigits) },
    ]),
    selection("article", "1", [
      { level: "paragraph", label: one(SPECIFIED.subdivisionDigits) },
    ]),
    "label",
  ],
  [
    "a paragraph's suffix",
    selection("article", "1", [
      { level: "paragraph", label: `1${letters(SPECIFIED.subdivisionSuffix)}` },
    ]),
    selection("article", "1", [
      {
        level: "paragraph",
        label: `1${letters(SPECIFIED.subdivisionSuffix + 1)}`,
      },
    ]),
    "label",
  ],
  [
    "a numbered point's digits",
    selection("article", "1", [
      { level: "point", label: nine(SPECIFIED.subdivisionDigits) },
    ]),
    selection("article", "1", [
      { level: "point", label: one(SPECIFIED.subdivisionDigits) },
    ]),
    "label",
  ],
  [
    "a numbered point's suffix",
    selection("article", "1", [
      { level: "point", label: `1${letters(SPECIFIED.subdivisionSuffix)}` },
    ]),
    selection("article", "1", [
      { level: "point", label: `1${letters(SPECIFIED.subdivisionSuffix + 1)}` },
    ]),
    "label",
  ],
  [
    "a dotted point's length",
    selection("article", "1", [
      { level: "point", label: dotted(SPECIFIED.labelLength) },
    ]),
    selection("article", "1", [
      { level: "point", label: dotted(SPECIFIED.labelLength + 1) },
    ]),
    "schema",
  ],
  [
    "a subparagraph's digits",
    selection("article", "1", [
      { level: "subparagraph", label: nine(SPECIFIED.subdivisionDigits) },
    ]),
    selection("article", "1", [
      { level: "subparagraph", label: one(SPECIFIED.subdivisionDigits) },
    ]),
    "label",
  ],
  [
    "a lettered point's letters",
    selection("article", "1", [
      { level: "point", label: letters(SPECIFIED.pointLetters) },
    ]),
    selection("article", "1", [
      { level: "point", label: letters(SPECIFIED.pointLetters + 1) },
    ]),
    "label",
  ],
  [
    "a recital's digits",
    selection("recital", nine(SPECIFIED.subdivisionDigits)),
    selection("recital", one(SPECIFIED.subdivisionDigits)),
    "label",
  ],
  [
    "an indent's digits",
    selection("article", "1", [
      { level: "indent", label: nine(SPECIFIED.subdivisionDigits) },
    ]),
    selection("article", "1", [
      { level: "indent", label: one(SPECIFIED.subdivisionDigits) },
    ]),
    "label",
  ],
  [
    "a sentence's digits",
    selection("article", "1", [], nine(SPECIFIED.subdivisionDigits)),
    selection("article", "1", [], one(SPECIFIED.subdivisionDigits)),
    "schema",
  ],
  // Version 1 labels: one provision, one label.
  [
    "a compatibility form of a Roman numeral",
    selection("annex", "IV"),
    selection("annex", "\u2163"),
    "unsupported-label",
  ],
  [
    "the Kelvin sign, folded by canonical normalisation",
    selection("annex", "K"),
    selection("annex", "\u212a"),
    "unsupported-label",
  ],
  [
    "the Angstrom sign, folded by canonical normalisation",
    selection("annex", "A"),
    selection("annex", "\u212b"),
    "unsupported-label",
  ],
  [
    "a leading zero in a dotted point",
    selection("article", "1", [{ level: "point", label: "1.1" }]),
    selection("article", "1", [{ level: "point", label: "1.01" }]),
    "unsupported-label",
  ],
  [
    "a leading zero",
    selection("annex", "1"),
    selection("annex", "01"),
    "unsupported-label",
  ],
  [
    "a leading zero in a later group",
    selection("annex", "II.5"),
    selection("annex", "II.05"),
    "unsupported-label",
  ],
  [
    "periods between groups only",
    selection("annex", "I.A"),
    selection("annex", "I..A"),
    "unsupported-label",
  ],
  [
    "a letter outside ASCII",
    selection("annex", "A"),
    selection("annex", "\u00c4"),
    "unsupported-label",
  ],
  [
    "a digit outside ASCII",
    selection("annex", "3"),
    selection("annex", "\u0663"),
    "unsupported-label",
  ],
];

describe("every bound, at it and one past it", () => {
  test("the code's bounds are the ones specified", () => {
    expect({
      depth: MAX_EU_PATH_DEPTH,
      nestedPoints: MAX_NESTED_POINTS,
      labelLength: MAX_EU_LABEL_LENGTH,
      articleDigits: EU_ARTICLE_DIGITS,
      articleSuffix: MAX_ARTICLE_SUFFIX,
      subdivisionDigits: EU_SUBDIVISION_DIGITS,
      subdivisionSuffix: MAX_SUBDIVISION_SUFFIX,
      pointLetters: MAX_POINT_LETTERS,
      anchorSegments: MAX_EU_ANCHOR_SEGMENTS,
      anchorLength: MAX_EU_ANCHOR_LENGTH,
      storedBytes: MAX_STORED_SELECTION_BYTES,
    }).toEqual(SPECIFIED);
  });

  test.each(BOUNDS)("%s", (_name, atBound, pastBound, reason) => {
    // At the bound: every writer and reader accepts it, the same bytes.
    const stored = valueOf(encodeEuSelectionWire(atBound));
    expect(stored).toBe(bytesOf(atBound));
    expect(valueOf(decodeEuSelectionWire(stored))).toEqual(atBound);
    expect(anchorOf(atBound)).toBe(anchorText(atBound));
    expect(valueOf(parseEuPathAnchor(anchorText(atBound)))).toEqual(atBound);

    // One past it: each refuses it, with the same reason.
    const reasons = [
      reasonOf(errorOf(checkEuSelection(pastBound))),
      reasonOf(errorOf(euPathAnchor(pastBound))),
      encodeReason(pastBound),
      decodeReason(bytesOf(pastBound)),
      reasonOf(errorOf(parseEuPathAnchor(anchorText(pastBound)))),
    ];
    expect(reasons).toEqual([reason, reason, reason, reason, reason]);
  });

  // The longest anchor the printer prints: every segment at its longest.
  const longest = selection(
    "annex",
    "A".repeat(SPECIFIED.labelLength),
    [
      { level: "part", label: "B".repeat(SPECIFIED.labelLength) },
      { level: "title", label: "C".repeat(SPECIFIED.labelLength) },
      { level: "chapter", label: "D".repeat(SPECIFIED.labelLength) },
      { level: "section", label: "E".repeat(SPECIFIED.labelLength) },
      ...Array.from({ length: SPECIFIED.nestedPoints }, () => ({
        level: "point" as const,
        label: dotted(SPECIFIED.labelLength),
      })),
    ],
    nine(SPECIFIED.subdivisionDigits),
  );

  test("the longest anchor, at the length and segment bounds, reads back", () => {
    const anchor = anchorOf(longest);
    expect(anchor.length).toBe(SPECIFIED.anchorLength);
    expect(anchor.replaceAll(/[^-]/gu, "")).toHaveLength(
      SPECIFIED.anchorSegments - 1,
    );
    expect(valueOf(parseEuPathAnchor(anchor))).toEqual(longest);
  });

  test("one past the anchor's length is refused before it is split", () => {
    expect(
      errorOf(parseEuPathAnchor("x".repeat(SPECIFIED.anchorLength + 1))),
    ).toEqual({ reason: "schema" });
    // Within the length, the same text is read, and is no anchor.
    expect(
      errorOf(parseEuPathAnchor("x".repeat(SPECIFIED.anchorLength))),
    ).toEqual({ reason: "not-an-anchor" });
    expect(
      errorOf(parseEuPathAnchor(`art_1${"-pt_a".repeat(100_000)}`)),
    ).toEqual({ reason: "schema" });
  });

  test("one past the segment count is refused before any segment is read", () => {
    const junk = (count: number) =>
      Array.from({ length: count }, () => "x").join("-");
    expect(
      errorOf(parseEuPathAnchor(junk(SPECIFIED.anchorSegments + 1))),
    ).toEqual({ reason: "schema" });
    expect(errorOf(parseEuPathAnchor(junk(SPECIFIED.anchorSegments)))).toEqual({
      reason: "not-an-anchor",
    });
  });

  test("the stored form's size is refused before it is parsed, one past the bound", () => {
    expect(decodeReason("x".repeat(SPECIFIED.storedBytes))).toBe("not-json");
    expect(decodeReason("x".repeat(SPECIFIED.storedBytes + 1))).toBe(
      "too-large",
    );
  });

  test("a child list past the bound is refused before its children are read", () => {
    const many = Array.from({ length: 100_000 }, () => ({ nothing: true }));
    expect(
      errorOf(
        checkEuSelection({ ...selection("article", "1"), children: many }),
      ),
    ).toEqual({ reason: "schema" });
  });
});

describe("dotted points", () => {
  test("one point `1.1` and point `1` holding point `1` are two provisions", () => {
    const dottedPoint = selection("annex", "I", [
      { level: "point", label: "1.1" },
    ]);
    const nested = selection("annex", "I", [
      { level: "point", label: "1" },
      { level: "point", label: "1" },
    ]);
    expect(anchorOf(dottedPoint)).toBe("anx_I-num_1.1");
    expect(anchorOf(nested)).toBe("anx_I-num_1-num_1");
    expect(valueOf(encodeEuSelectionWire(dottedPoint))).not.toBe(
      valueOf(encodeEuSelectionWire(nested)),
    );
    expect(valueOf(parseEuPathAnchor("anx_I-num_1.1"))).toEqual(dottedPoint);
    // The existing parser reads neither as anything.
    expect(parseEuProvisionAnchor("art_1-num_1.1")).toBeNull();
    expect(parseEuProvisionAnchor("anx_I-num_1.1")).toBeNull();
    expect(parseEuProvisionAnchor("anx_I-num_1-num_1")).toBeNull();
  });
});
