import { describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  documentAstSchema,
  omitDerivablePlainText,
  parseDocumentAst,
  plainTextOf,
  projectBlockText,
  projectPlainText,
} from "./document-ast";
import {
  flattenInlineText,
  hasInlineChildren,
  isInline,
  isInlineArray,
} from "./inline";
import type { Inline } from "./inline";

/**
 * One sample per declared inline kind.
 *
 * Total over `Inline["type"]`, so a kind added to the union without a
 * sample is a type error. The tests then run every sample through both
 * readers, which is what binds the strict schema to its persisted
 * counterpart: a kind the persisted reader has no branch for would be
 * read as unrecognised and degraded to plain text, and the round trip
 * below fails on exactly that.
 */
const SAMPLES = {
  text: { type: "text", text: "Article " },
  "line-break": { type: "line-break" },
  "page-anchor": { type: "page-anchor", label: "495" },
  bold: { type: "bold", children: [{ type: "text", text: "5" }] },
  italic: { type: "italic", children: [{ type: "text", text: "obiter" }] },
  underline: { type: "underline", children: [{ type: "text", text: "not" }] },
  superscript: { type: "superscript", children: [{ type: "text", text: "3" }] },
  subscript: { type: "subscript", children: [{ type: "text", text: "2" }] },
  link: {
    type: "link",
    href: "#art-5",
    children: [{ type: "text", text: "ref" }],
  },
  citation: {
    type: "citation",
    cite: "Rep. 2019, 412",
    href: "https://reports.test/2019/412",
    children: [{ type: "text", text: "the earlier case" }],
    target: {
      status: "identified",
      identifiers: [{ type: "reporter-citation", value: "347 U.S. 483" }],
    },
    pin: {
      raw: "495–97 & n. 12",
      parts: [
        { kind: "page", start: "495", end: "97" },
        { kind: "footnote", start: "12" },
      ],
      reporter: { type: "reporter-citation", value: "347 U.S. 483" },
    },
  },
  gap: {
    type: "gap",
    kind: "separate-file",
    file: "https://files.test/annex-1.pdf",
    page: 3,
    children: [{ type: "text", text: "\uFFFC" }],
  },
} satisfies Record<Inline["type"], Inline>;

const EVERY_KIND: Inline[] = Object.values(SAMPLES);

describe("inline AST", () => {
  test("validates and flattens nested inline content", () => {
    const inlines: Inline[] = [
      { type: "text", text: "Article " },
      { type: "bold", children: [{ type: "text", text: "5" }] },
      { type: "line-break" },
      {
        type: "link",
        href: "#art-5",
        children: [
          { type: "italic", children: [{ type: "text", text: "ref" }] },
        ],
      },
    ];

    expect(isInlineArray(inlines)).toBe(true);
    expect(flattenInlineText(inlines)).toBe("Article 5\nref");
  });

  test("every declared kind is accepted by the canonical guard", () => {
    for (const sample of EVERY_KIND) {
      expect(isInline(sample)).toBe(true);
    }
    expect(isInlineArray(EVERY_KIND)).toBe(true);
  });

  test("the kinds that nest children are exactly the ones that carry them", () => {
    for (const sample of EVERY_KIND) {
      expect(hasInlineChildren(sample)).toBe("children" in sample);
    }
  });

  test("every declared kind survives the persisted reader unchanged", () => {
    const parsed = parseDocumentAst({
      version: 1,
      blocks: [
        { id: "p1", anchorId: "p-1", type: "paragraph", inlines: EVERY_KIND },
      ],
    });
    const block = parsed?.blocks.at(0);
    expect(block?.type === "paragraph" ? block.inlines : null).toEqual(
      EVERY_KIND,
    );
  });
});

describe("text axis", () => {
  test("a citation contributes its children, never its printed cite", () => {
    expect(plainTextOf([SAMPLES.citation])).toBe("the earlier case");
    expect(flattenInlineText([SAMPLES.citation])).toBe("the earlier case");
  });

  test("superscript, subscript and underline contribute their children", () => {
    expect(
      plainTextOf([SAMPLES.superscript, SAMPLES.subscript, SAMPLES.underline]),
    ).toBe("32not");
  });

  test("only a declared note separates from a digit through both readers", () => {
    const inlines: Inline[] = [
      { type: "text", text: "2026" },
      {
        type: "superscript",
        role: "note-mark",
        children: [{ type: "text", text: "3" }],
      },
      { type: "text", text: ") (10" },
      { type: "superscript", children: [{ type: "text", text: "6" }] },
      { type: "text", text: ")" },
    ];
    const ast = v.parse(documentAstSchema, {
      ...parseDocumentAst({ version: 1, blocks: [] }),
      version: 1,
      blocks: [
        {
          id: "p1",
          anchorId: "p-1",
          type: "paragraph",
          inlines,
          plainText: projectPlainText(inlines),
        },
      ],
    });
    const block = parseDocumentAst(omitDerivablePlainText(ast))?.blocks.at(0);
    expect(block?.type === "paragraph" && block.inlines).toEqual(inlines);
    expect(block?.type === "paragraph" && block.plainText).toBe(
      "2026 3) (10^6)",
    );
    expect(plainTextOf(inlines)).toBe("20263) (106)");
  });

  test("a note with its own punctuation respects existing separation", () => {
    const note = {
      type: "superscript",
      role: "note-mark",
      children: [{ type: "text", text: "3)" }],
    } satisfies Inline;
    const raised = {
      type: "superscript",
      children: [{ type: "bold", children: [note] }],
    } satisfies Inline;
    expect(
      projectPlainText(
        [{ type: "text", text: "2026" }, raised],
        undefined,
        "law",
      ),
    ).toBe("2026 3)");
    for (const text of ["2026", "2026 "]) {
      expect(projectPlainText([{ type: "text", text }, note])).toBe("2026 3)");
    }
    expect(projectPlainText([{ type: "text", text: "day" }, note])).toBe(
      "day3)",
    );
  });

  test("numeric superscripts keep their boundary in searchable text", () => {
    expect(
      flattenInlineText([
        { type: "text", text: "art. 505" },
        {
          type: "superscript",
          children: [{ type: "bold", children: [{ type: "text", text: "9" }] }],
        },
        { type: "text", text: " k.p.c." },
      ]),
    ).toBe("art. 505^9 k.p.c.");
    expect(
      flattenInlineText([
        { type: "superscript", children: [{ type: "text", text: "note" }] },
      ]),
    ).toBe("note");
  });

  test("adjacent numeric superscripts share one index boundary", () => {
    const split: Inline[] = [
      { type: "text", text: "398" },
      { type: "superscript", children: [{ type: "text", text: "1" }] },
      { type: "superscript", children: [{ type: "text", text: "2" }] },
    ];
    const formattedSplit: Inline[] = [
      { type: "text", text: "398" },
      {
        type: "superscript",
        children: [{ type: "bold", children: [{ type: "text", text: "1" }] }],
      },
      {
        type: "italic",
        children: [
          { type: "superscript", children: [{ type: "text", text: "2" }] },
        ],
      },
    ];
    const joined: Inline[] = [
      { type: "text", text: "398" },
      { type: "superscript", children: [{ type: "text", text: "12" }] },
    ];
    const literal: Inline[] = [{ type: "text", text: "398¹²" }];
    const projections = [split, formattedSplit, joined, literal].map(
      (inlines) => projectPlainText(inlines),
    );
    const tokens = projections.map((projection) =>
      projection.split(/[^\p{L}\p{N}]+/u).filter(Boolean),
    );

    expect(projections).toEqual(["398^12", "398^12", "398^12", "398^12"]);
    expect(tokens).toEqual([
      ["398", "12"],
      ["398", "12"],
      ["398", "12"],
      ["398", "12"],
    ]);
  });

  test("a character between numeric superscripts starts a new index boundary", () => {
    expect(
      projectPlainText([
        { type: "text", text: "398" },
        { type: "superscript", children: [{ type: "text", text: "1" }] },
        { type: "text", text: " " },
        { type: "superscript", children: [{ type: "text", text: "2" }] },
      ]),
    ).toBe("398^1 ^2");
  });

  test("literal superscript digits share the search projection across inline boundaries", () => {
    const inlines: Inline[] = [
      { type: "text", text: "art. 505" },
      { type: "bold", children: [{ type: "text", text: "⁹" }] },
    ];
    expect(flattenInlineText(inlines)).toBe("art. 505^9");
    expect(plainTextOf(inlines)).toBe("art. 505⁹");
  });

  test("validation replaces only line-break nodes and preserves rendered digits", () => {
    expect(
      flattenInlineText(
        [
          { type: "text", text: "505\n" },
          { type: "superscript", children: [{ type: "text", text: "9" }] },
          { type: "line-break" },
          { type: "text", text: "k.p.c." },
        ],
        "validation",
      ),
    ).toBe("505\n9 k.p.c.");
  });

  test("numeric indices retain context across containers without changing units or footnotes", () => {
    expect(
      flattenInlineText([
        { type: "text", text: "505" },
        {
          type: "bold",
          children: [
            { type: "superscript", children: [{ type: "text", text: "9" }] },
          ],
        },
      ]),
    ).toBe("505^9");
    for (const base of ["m", "Body", "Body.", "("]) {
      expect(
        flattenInlineText([
          { type: "text", text: base },
          { type: "superscript", children: [{ type: "text", text: "2" }] },
        ]),
      ).toBe(`${base}2`);
    }
    expect(flattenInlineText([{ type: "text", text: "20 m²" }])).toBe("20 m²");
  });

  test("a page anchor still contributes nothing", () => {
    expect(plainTextOf([SAMPLES["page-anchor"]])).toBe("");
  });
});

describe("citation", () => {
  test("requires the reference as the publisher printed it", () => {
    expect(isInline({ ...SAMPLES.citation, cite: "" })).toBe(false);
  });

  test("is valid without a link: not every printed reference has one", () => {
    const { href: _href, ...unlinked } = SAMPLES.citation;
    expect(isInline(unlinked)).toBe(true);
  });
});

/** Whether both readers accept one citation inline. */
const readers = (citation: unknown) => ({
  canonical: isInline(citation),
  persisted:
    parseDocumentAst({
      version: 1,
      blocks: [
        { id: "p1", anchorId: "p-1", type: "paragraph", inlines: [citation] },
      ],
    }) !== null,
});

const persistedCitation = (citation: unknown): unknown => {
  const block = parseDocumentAst({
    version: 1,
    blocks: [
      { id: "p1", anchorId: "p-1", type: "paragraph", inlines: [citation] },
    ],
  })?.blocks.at(0);
  return block?.type === "paragraph" ? block.inlines.at(0) : undefined;
};

describe("citation target and pin", () => {
  const { pin: _pin, target: _target, ...plain } = SAMPLES.citation;

  test("a citation written before either field decodes without them", () => {
    const decoded = persistedCitation(plain);
    expect(decoded).toEqual(plain);
    expect(Object.keys(decoded ?? {}).toSorted()).toEqual(
      Object.keys(plain).toSorted(),
    );
  });

  test("an unresolved target carries no identifiers", () => {
    const unresolved = {
      ...plain,
      target: { status: "unresolved", reason: "missing-antecedent" },
    };
    expect(readers(unresolved)).toEqual({ canonical: true, persisted: true });
    expect(
      readers({
        ...plain,
        target: {
          status: "unresolved",
          reason: "missing-antecedent",
          identifiers: SAMPLES.citation.target.identifiers,
        },
      }),
    ).toEqual({ canonical: false, persisted: false });
  });

  const reporter = { type: "reporter-citation", value: "347 U.S. 483" };
  const malformed = {
    "no identifiers": {
      target: { status: "identified", identifiers: [] },
    },
    "too many identifiers": {
      target: {
        status: "identified",
        identifiers: Array.from({ length: 33 }, (_, index) => ({
          type: "reporter-citation",
          value: `${String(index + 1)} U.S. 1`,
        })),
      },
    },
    "an unknown reason": {
      target: { status: "unresolved", reason: "guessed" },
    },
    "a letter in a page": {
      pin: { raw: "49a", parts: [{ kind: "page", start: "49a" }] },
    },
    "an empty raw pin": {
      pin: { raw: "", parts: [{ kind: "page", start: "495" }] },
    },
    "an overlong raw pin": {
      pin: { raw: "4".repeat(129), parts: [{ kind: "page", start: "4" }] },
    },
    "no parts": { pin: { raw: "495", parts: [] } },
    "nine parts": {
      pin: {
        raw: "1, 2, 3, 4, 5, 6, 7, 8, 9",
        parts: Array.from({ length: 9 }, (_, index) => ({
          kind: "page",
          start: String(index + 1),
        })),
      },
    },
    "an undeclared key in a part": {
      pin: { raw: "495", parts: [{ kind: "page", start: "495", line: 3 }] },
    },
    "a reporter of another identifier type": {
      pin: {
        raw: "495",
        parts: [{ kind: "page", start: "495" }],
        reporter: { type: "ecli", value: "ECLI:US:1954:483" },
      },
    },
  } as const;

  test("a malformed target or pin fails both readers instead of being dropped", () => {
    for (const [name, fields] of Object.entries(malformed)) {
      expect({ name, ...readers({ ...plain, ...fields }) }).toEqual({
        name,
        canonical: false,
        persisted: false,
      });
    }
  });

  test("a star page and a paragraph pin are valid", () => {
    expect(
      readers({
        ...plain,
        pin: {
          raw: "at *3, ¶ 12",
          parts: [
            { kind: "page", start: "*3" },
            { kind: "paragraph", start: "12" },
          ],
          reporter,
        },
      }),
    ).toEqual({ canonical: true, persisted: true });
  });
});

test.each([
  ["18", "3a", "18^3a"],
  ["353", "(1)", "353^(1)"],
  ["10", "x−1", "10^x−1"],
  ["5.2.1.0", "2,6", "5.2.1.0^2,6"],
  ["SO4", "2+", "SO4^2+"],
  ["1", "er", "1er"],
  ["6", "th", "6th"],
  ["30", "o", "30°"],
  ["2.", "o", "2.º"],
  ["2.", "a", "2.ª"],
  ["m", "3", "m3"],
])("law projection of %s with raised %s", (base, text, expected) => {
  const inlines: Inline[] = [
    { type: "text", text: base },
    { type: "superscript", children: [{ type: "text", text }] },
  ];
  expect(projectPlainText(inlines, undefined, "law")).toBe(expected);
  expect(flattenInlineText(inlines, "rendered")).toBe(base + text);
  if (base === "18" || base === "353") {
    expect(projectPlainText(inlines)).toBe(base + text);
  }
});

test("signed powers have one search spelling", () => {
  for (const sign of "+-‐‑‒–—―−﹣－⁻⁺") {
    const expected = sign === "+" || sign === "⁺" ? "10^+2" : "10^-2";
    const nodes: Inline[] = [
      { type: "text", text: "10" },
      { type: "superscript", children: [{ type: "text", text: `${sign}2` }] },
    ];
    expect(projectPlainText(nodes)).toBe(expected);
    expect(projectPlainText(nodes, undefined, "law")).toBe(expected);
    expect(flattenInlineText(nodes, "rendered")).toBe(`10${sign}2`);
  }
});

test("inline/scripts preserve numeric boundaries and rendered offsets", async () => {
  await assertProperty(
    "inline/scripts preserve numeric boundaries and rendered offsets",
    fc.property(fc.nat(), fc.nat(), (base, index) => {
      for (const sample of EVERY_KIND) {
        const children: Inline[] = [{ type: "text", text: String(index) }];
        const content =
          hasInlineChildren(sample) &&
          sample.type !== "superscript" &&
          sample.type !== "subscript"
            ? [{ ...sample, children }]
            : children;
        for (const script of [SAMPLES.superscript, SAMPLES.subscript]) {
          const nodes: Inline[] = [
            sample,
            { type: "text", text: ` ${base}` },
            { ...script, children: content },
          ];
          const suffix =
            String(base) + (script.type === "superscript" ? "^" : "_") + index;
          expect(
            projectPlainText(nodes, undefined, "law").endsWith(suffix),
          ).toBe(true);
          if (script.type === "superscript") {
            expect(projectPlainText(nodes).endsWith(suffix)).toBe(true);
          }
          expect(flattenInlineText(nodes, "rendered")).toBe(
            `${flattenInlineText([sample], "rendered")} ${base}${index}`,
          );
        }
      }
    }),
  );
});

/** The forms EU acts print, with a note mark beside each. */
const EU_SCRIPT_FORMS = [
  // 32013R0284 EN, 32025R1926 CS and SK, 32013R0284 SK, 32017R0654 EN and DE.
  { base: "7 × 10", text: "– 6", law: "7 × 10^-6", search: "7 × 10^-6" },
  {
    base: "méně než 9 × 10",
    text: "–\u00A06",
    law: "méně než 9 × 10^-6",
    search: "méně než 9 × 10^-6",
  },
  { base: "Vp = 10", text: "- 5", law: "Vp = 10^-5", search: "Vp = 10^-5" },
  { base: "10", text: "− 6", law: "10^-6", search: "10^-6" },
  { base: "100 min", text: "– 1", law: "100 min^-1", search: "100 min– 1" },
  { base: "Tag", text: "–\u00A01", law: "Tag^-1", search: "Tag–\u00A01" },
  // 32023R0996 EN, CS, SK and DE; 32026R0331.
  { base: "10^-7 K", text: "–1", law: "10^-7 K^-1", search: "10^-7 K–1" },
  { base: "2,0 MJkg", text: "-1", law: "2,0 MJkg^-1", search: "2,0 MJkg-1" },
  { base: "(m · s)", text: "-2", law: "(m · s)^-2", search: "(m · s)-2" },
  // 32017R0654 EN, CS, SK and DE.
  {
    base: "(%speed/90)",
    text: "3,5",
    law: "(%speed/90)^3,5",
    search: "(%speed/90)3,5",
  },
  {
    base: "( % otáček/90)",
    text: "3.5",
    law: "( % otáček/90)^3.5",
    search: "( % otáček/90)3.5",
  },
  // 32023R0996 EN, CS, SK and DE: a decimal is never part of a unit.
  { base: "103V", text: "2,65", law: "103V^2,65", search: "103V2,65" },
  // 32013L0035; 32015R1861 prints a space before its symbol.
  { base: "f", text: "1,05", law: "f^1,05", search: "f1,05" },
  { base: "103 V", text: "2,65", law: "103 V^2,65", search: "103 V2,65" },
  // 32020R0354 and 32016R1628.
  { base: "BW", text: "0,75", law: "BW^0,75", search: "BW0,75" },
  { base: "CO", text: "0.784", law: "CO^0.784", search: "CO0.784" },
] as const;

const superscript = (text: string): Inline => ({
  type: "superscript",
  children: [{ type: "text", text }],
});

test.each(EU_SCRIPT_FORMS)(
  "$base with raised $text is read as a power of its base",
  ({ base, law, search, text }) => {
    const note: Inline = {
      type: "superscript",
      role: "note-mark",
      children: [{ type: "text", text: "(1)" }],
    };
    const nodes: Inline[] = [{ type: "text", text: base }, superscript(text)];
    const noted: Inline[] = [...nodes, note, { type: "text", text: "; and" }];
    expect(flattenInlineText(nodes, "law")).toBe(law);
    expect(flattenInlineText(nodes)).toBe(search);
    expect(flattenInlineText(noted, "law")).toBe(`${law} (1); and`);
    expect(flattenInlineText(noted)).toBe(`${search} (1); and`);
    expect(flattenInlineText(noted, "rendered")).toBe(`${base}${text}(1); and`);
  },
);

test("a unit, a formula sign and a possible note keep their plain spelling", () => {
  for (const [base, text] of [
    ["500 m", "3"],
    ["20 m", "2"],
    ["km", "2"],
    ["m/s", "2"],
    ["the operator (see below)", "2"],
    ["the operator", "1"],
  ] as const) {
    const nodes: Inline[] = [{ type: "text", text: base }, superscript(text)];
    expect(flattenInlineText(nodes, "law")).toBe(base + text);
    expect(flattenInlineText(nodes)).toBe(base + text);
  }
  const lowered: Inline[] = [
    { type: "text", text: "CO" },
    { type: "subscript", children: [{ type: "text", text: "2" }] },
  ];
  expect(flattenInlineText(lowered, "law")).toBe("CO2");
  for (const base of ["(see below)", "the operator"]) {
    const noted: Inline[] = [
      { type: "text", text: base },
      {
        type: "superscript",
        role: "note-mark",
        children: [{ type: "text", text: "1,2" }],
      },
    ];
    expect(flattenInlineText(noted, "law")).toBe(`${base}1,2`);
  }
});

test("a raised sign without its number never takes the next word's number", () => {
  const nodes: Inline[] = [
    { type: "text", text: "NO" },
    { type: "subscript", children: [{ type: "text", text: "3" }] },
    superscript("–"),
    { type: "text", text: " 6 mg/l" },
  ];
  expect(flattenInlineText(nodes, "law")).toBe("NO3^– 6 mg/l");
});

test("inline/script numbers stay apart from their base at exact offsets", async () => {
  await assertProperty(
    "inline/script numbers stay apart from their base at exact offsets",
    fc.property(
      fc.array(
        fc.record({
          base: fc.constantFrom("10", "min", "(a/90)", "s ", "§ 5", "10⁹ ", ""),
          sign: fc.constantFrom("", "-", "– ", "−\u00A0", "+ ", "⁻"),
          number: fc.constantFrom("1", "6", "25", "3,5", "2.65"),
          padding: fc.constantFrom("", " "),
          type: fc.constantFrom("superscript", "subscript"),
          note: fc.boolean(),
        }),
        { minLength: 1, maxLength: 4 },
      ),
      (runs) => {
        const nodes = runs.flatMap(
          ({ base, note, number, padding, sign, type }): Inline[] => [
            { type: "text", text: `; ${base}` },
            {
              type,
              children: [{ type: "text", text: `${padding}${sign}${number}` }],
            },
            ...(note
              ? [
                  {
                    type: "superscript",
                    role: "note-mark",
                    children: [{ type: "text", text: "7)" }],
                  } satisfies Inline,
                ]
              : []),
          ],
        );
        const rendered = flattenInlineText(nodes, "rendered");
        const digit = /\p{Nd}/u;
        for (const projection of ["law", "search"] as const) {
          const offsets: number[] = [];
          const text = flattenInlineText(nodes, projection, offsets);
          expect(text).toBe(flattenInlineText(nodes, projection));
          const at = (index: number) =>
            offsets.length === 0 ? index : (offsets[index] ?? -1);
          expect([0, text.length]).toContain(offsets.length);
          let previous = 0;
          for (let index = 0; index < text.length; index += 1) {
            // Every digit is the printed digit, and the map never runs back.
            if (digit.test(text.charAt(index))) {
              expect(normalizeUnicode(rendered.charAt(at(index)), "NFKC")).toBe(
                text.charAt(index),
              );
            }
            expect(at(index)).toBeGreaterThanOrEqual(previous);
            previous = at(index);
          }
        }
        let start = 0;
        const projected = flattenInlineText(nodes, "law");
        for (const { base, number, sign, type } of runs) {
          const signed = sign.trim().replaceAll(/[–−⁻]/gu, "-");
          if (type === "superscript" && signed && /[\d\p{L})] ?$/u.test(base)) {
            expect(projected.slice(start)).toContain(`^${signed}${number}`);
          }
          // Raised or lowered, no digit of the number touches one of the base.
          if (digit.test(base.trim().slice(-1))) {
            expect(projected.slice(start)).not.toContain(
              `${base.trim()}${sign}${number}`,
            );
          }
          start = projected.indexOf(";", start) + 1;
        }
      },
    ),
  );
});

/** The signs publishers print, and how law text spells each behind its mark. */
const LAW_SIGNS = {
  "-": "-",
  "–": "-",
  "—": "-",
  "−": "-",
  "‐": "-",
  "‑": "-",
  "‒": "-",
  "+": "+",
  "⁺": "+",
} as const;
const PRINTED_SIGNS = [
  "-",
  "–",
  "—",
  "−",
  "‐",
  "‑",
  "‒",
  "+",
  "⁺",
] as const satisfies (keyof typeof LAW_SIGNS)[];
const signOf = (printed: keyof typeof LAW_SIGNS): string => LAW_SIGNS[printed];

test.each<[string, Inline[], (sign: string) => string]>([
  [
    "behind a full stop",
    [{ type: "text", text: "2000 min." }],
    (sign) => `2000 min.^${sign}1`,
  ],
  ["behind a comma", [{ type: "text", text: "s," }], (sign) => `s,^${sign}1`],
  [
    "behind a percent sign",
    [{ type: "text", text: "5 %" }],
    (sign) => `5 %^${sign}1`,
  ],
  [
    "behind a minus left on the line",
    [{ type: "text", text: "10-" }],
    (sign) => `10-^${sign}1`,
  ],
])("a signed number raised %s keeps its mark", (_, base, expected) => {
  for (const printed of PRINTED_SIGNS) {
    expect(
      flattenInlineText([...base, superscript(`${printed}1`)], "law"),
    ).toBe(expected(signOf(printed)));
  }
});

test("a raised piece that goes on behind its signed number keeps the mark", () => {
  for (const printed of PRINTED_SIGNS) {
    const sign = signOf(printed);
    expect(
      flattenInlineText(
        [
          { type: "text", text: "(1 - " },
          {
            type: "italic",
            children: [
              { type: "text", text: "e" },
              {
                type: "superscript",
                children: [
                  { type: "text", text: `${printed}0,3 · P` },
                  {
                    type: "subscript",
                    children: [{ type: "text", text: "hyd" }],
                  },
                ],
              },
            ],
          },
          { type: "text", text: ")" },
        ],
        "law",
      ),
    ).toBe(`(1 - e^${sign}0,3 · Phyd)`);
    // The number of a power, and behind it the sign of a note.
    expect(
      flattenInlineText(
        [
          { type: "text", text: "(m" },
          superscript(`${printed}1(3e)`),
          { type: "text", text: " (CV" },
        ],
        "law",
      ),
    ).toBe(`(m^${sign}1(3e) (CV`);
  }
});

test("a signed note number with its bracket is no power", () => {
  for (const printed of PRINTED_SIGNS) {
    for (const note of ["1)", "12)", "1 )", "1,2)"]) {
      for (const base of ["word", "word.", "(word)"]) {
        expect(
          flattenInlineText(
            [{ type: "text", text: base }, superscript(`${printed}${note}`)],
            "law",
          ),
        ).not.toContain("^");
      }
    }
  }
});

test("digits raised behind a sign on the line are a power of the number before it", () => {
  for (const printed of PRINTED_SIGNS) {
    expect(
      flattenInlineText(
        [
          { type: "text", text: `2 x 10${printed}` },
          superscript("3"),
          { type: "text", text: " mol" },
        ],
        "law",
      ),
    ).toBe(`2 x 10${printed}^3 mol`);
    // Behind a word, a dash alone gives the number no base.
    expect(
      flattenInlineText(
        [{ type: "text", text: `word ${printed}` }, superscript("3")],
        "law",
      ),
    ).not.toContain("^");
  }
});

test("inline/scripts a raised sign and number never lose their mark", async () => {
  await assertProperty(
    "inline/scripts a raised sign and number never lose their mark",
    fc.property(
      fc.constantFrom("10", "min.", "s,", "m", "(a)", "%", "10-", "“", "µ/"),
      fc.constantFrom(...PRINTED_SIGNS),
      fc.constantFrom("", " ", "\u00A0"),
      fc.constantFrom("1", "6", "12", "0,3", "2.65"),
      fc.constantFrom("", " · P", "(3e)", "/2", " h"),
      fc.constantFrom("", " ", "\n"),
      (base, printed, space, number, behind, gap) => {
        const raised = superscript(`${printed}${space}${number}${behind}`);
        const nodes: Inline[] = [{ type: "text", text: base }, raised];
        expect(flattenInlineText(nodes, "law")).toContain(
          `^${signOf(printed)}${number}`,
        );
        // Past a space the older reading still sees a number, and a letter
        // where the signed number is all that is raised.
        const pastSpace = (before: string) =>
          flattenInlineText([line(before), raised], "law");
        const marked = `^${signOf(printed)}${number}`;
        expect(pastSpace("10 ")).toBe(`10 ${marked}${behind}`);
        if (behind === "") {
          expect(pastSpace("m ")).toBe(`m ${marked}`);
        } else {
          expect(pastSpace("m ")).not.toContain("^");
        }
        // White space that is no base, and the start of a line.
        for (const before of ["", "\n", `.${gap || " "}`]) {
          expect(
            flattenInlineText([{ type: "text", text: before }, raised], "law"),
          ).not.toContain("^");
        }
        // Without a raised piece nothing gets a mark.
        expect(
          flattenInlineText(
            [
              { type: "text", text: base },
              { type: "text", text: `${printed}${space}${number}${behind}` },
            ],
            "law",
          ),
        ).not.toContain("^");
        // Only law text reads this way: the stored and printed words do not.
        expect(flattenInlineText(nodes, "rendered")).toBe(
          `${base}${printed}${space}${number}${behind}`,
        );
      },
    ),
  );
});

test.each([
  ["10-", ["3,5"], "10-^3,5"],
  ["10-", ["3.5"], "10-^3.5"],
  ["10-", ["3", ",5"], "10-^3,5"],
  ["10-", ["3,", "5"], "10-^3,5"],
  ["5 m", ["2", "-1"], "5 m2^-1"],
  ["10", ["2", "-3"], "10^2^-3"],
  ["10", ["2", "– 0,5"], "10^2^-0,5"],
  ["e", ["- 0,3 . P"], "e^-0,3 . P"],
  ["N", [" -0,25 "], "N^-0,25 "],
  ["2 × 10", [" –4 "], "2 × 10^-4 "],
  ["15", [" 2"], "15 ^2"],
  ["10–", [" 1"], "10–^1"],
  ["word", [" 2"], "word 2"],
  ["2024", [" (Anm. 1)"], "2024 ^(Anm. 1)"],
  ["15", [" 2)"], "15 ^2)"],
  ["e", ["- 0,3", " . P"], "e^-0,3 . P"],
  ["e", ["-", " 0,3", " . P"], "e^-0,3 . P"],
  ["m", ["–1", "(3", "e)"], "m^-1(3e)"],
  ["m", ["-", "1(3e)"], "m^-1(3e)"],
  ["e", ["-", "1(3e)"], "e^-1(3e)"],
  ["5 m", ["2", "-1", "(3e)"], "5 m2^-1^(3e)"],
  ["5 m", ["-1", "-2"], "5 m^-1^-2"],
])("%s with %j raised reads %s", (base, pieces, expected) => {
  expect(
    flattenInlineText([line(base), ...pieces.map(superscript)], "law"),
  ).toBe(expected);
});

test("a number raised behind a letter and a dash on the line takes no mark", () => {
  const read = (base: string, raised: string) =>
    flattenInlineText([line(base), superscript(raised)], "law");
  for (const printed of PRINTED_SIGNS) {
    for (const word of [
      ..."m cm s min kg K non item a x".split(" "),
      "5 m",
      "(cm",
      "písm. m",
      "v souladu s",
      "spolu s",
      "1990s",
    ]) {
      for (const raised of ["1", "14", "1)", "(1)", "0,5", "a"]) {
        expect(read(`${word}${printed}`, raised)).toBe(
          `${word}${printed}${raised}`,
        );
      }
    }
    // Behind a digit the sign is the power's.
    expect(read(`10${printed}`, "3")).toBe(`10${printed}^3`);
  }
});

const LINE_BREAKS = ["\n", "\r\n", "\r", "\u2028", "\u2029", "\v", "\f"];

test.each<[string, (text: string) => Inline[]]>([
  ["a line break", (text: string) => [line(text)]],
  ["a raised line break", (text: string) => [superscript(text)]],
  ["a line break of its own", () => [{ type: "line-break" }]],
  [
    "a line break of its own, raised",
    () => [{ type: "superscript", children: [{ type: "line-break" }] }],
  ],
])("%s stays, and what is raised behind it takes no mark", (_, broken) => {
  for (const text of LINE_BREAKS) {
    for (const base of ["min.", "%", ",", "word", "(a)", "10", "5 m"]) {
      for (const printed of ["", ...PRINTED_SIGNS]) {
        const nodes: Inline[] = [
          line(base),
          ...broken(text),
          superscript(`${printed}1`),
        ];
        expect(flattenInlineText(nodes, "law")).toBe(
          flattenInlineText(nodes, "rendered"),
        );
      }
    }
  }
});

test("a raised piece keeps every line break it holds", () => {
  const read = (base: string, raised: string) =>
    flattenInlineText([line(base), superscript(raised)], "law");
  for (const text of LINE_BREAKS) {
    for (const raised of [`${text}-1`, ` ${text} -1`, `${text}2`]) {
      for (const base of ["10", "word", "(a)"]) {
        expect(read(base, raised)).toBe(`${base}${raised}`);
      }
    }
    for (const [raised, law] of [
      [`-${text}1`, `^-${text}1`],
      [`-1${text}`, `^-1${text}`],
      [`-1 ·${text}P`, `^-1 ·${text}P`],
    ] as const) {
      expect(read("10", raised)).toBe(`10${law}`);
    }
    for (const raised of [`${text}-1`, `-${text}1`]) {
      expect(read("min.", raised)).toBe(`min.${raised}`);
    }
  }
});

/**
 * The work of one law reading, counted and not timed, so that a busy machine
 * changes nothing: the signs handed to a pattern, and every look into a node.
 */
const workOf = (nodes: readonly Inline[]): number => {
  let looks = 0;
  const counted = (inline: Inline): Inline => {
    if (!hasInlineChildren(inline)) {
      return inline;
    }
    const children = inline.children.map(counted);
    return Object.defineProperty({ ...inline }, "children", {
      enumerable: true,
      get: () => {
        looks += 1;
        return children;
      },
    });
  };
  const input = nodes.map(counted);
  looks = 0;
  const tests = spyOn(RegExp.prototype, "test");
  const replacements = spyOn(String.prototype, "replaceAll");
  try {
    flattenInlineText(input, "law");
    return [
      ...tests.mock.calls.map(([text]) => text),
      ...replacements.mock.contexts,
    ].reduce<number>((sum, text) => sum + String(text).length, looks);
  } finally {
    tests.mockRestore();
    replacements.mockRestore();
  }
};

const nestedBold = (depth: number): Inline => {
  let inline: Inline = line("2");
  for (let level = 0; level < depth; level += 1) {
    inline = { type: "bold", children: [inline] };
  }
  return inline;
};

test.each<[string, number, (size: number) => Inline[]]>([
  [
    "one raised number in pieces",
    20_000,
    (size) => [
      line("10"),
      ...Array.from({ length: size }, (_, index) =>
        superscript(index % 2 === 0 ? "," : "1"),
      ),
    ],
  ],
  [
    "raised signs side by side",
    20_000,
    (size) => [
      line("10"),
      ...Array.from({ length: size }, () => superscript("x")),
    ],
  ],
  [
    "numbers side by side",
    20_000,
    (size) => [
      line("10"),
      ...Array.from({ length: size }, () => superscript("-1")),
    ],
  ],
  [
    "a raised number deep in emphasis",
    1000,
    (size) => [
      line("10"),
      ...Array.from({ length: 20 }, (): Inline => ({
        type: "superscript",
        children: [nestedBold(size)],
      })),
      ...Array.from({ length: 20 }, () => nestedBold(size)),
    ],
  ],
])("the work to read %s grows with its length", (_, size, build) => {
  const work = workOf(build(size));
  expect(work).toBeGreaterThan(size);
  // Twice as much is twice the work; four times would be its square.
  expect(workOf(build(size * 2)) / work).toBeLessThan(2.2);
});

/**
 * Where a split of raised signs can change what they say, so no reading keeps
 * it: two digits side by side are one number or two notes ("12"), and a sign
 * with its number behind a digit is a range or a second power ("2-1"). A
 * bracket raised by itself, and nothing else, is the sign of a note ("1" and
 * "(3e)").
 */
const canChangeMeaning = (left: string, right: string): boolean =>
  /\p{Nd}\s*$/u.test(left) && /^\s*(?:[+⁺\p{Dash}]\s*)?\p{Nd}/u.test(right);

test("inline/scripts a raised piece reads the same in one, two or three pieces", async () => {
  await assertProperty(
    "inline/scripts a raised piece reads the same in one, two or three pieces",
    fc.property(
      fc.constantFrom("10", "min.", "s,", "m", "kg", "(a)", "%", "10-", "e"),
      fc.constantFrom("", " ", ...PRINTED_SIGNS, " –"),
      fc.constantFrom("", " "),
      fc.constantFrom("1", "6", "12", "0,3", "2.65", "14,25"),
      fc.constantFrom("", " · P", "(3e)", "/2", " h", ")"),
      fc.nat(),
      fc.nat(),
      (base, sign, space, number, behind, first, second) => {
        const raised = `${sign}${sign.trim() === "" ? "" : space}${number}${behind}`;
        const cuts = [first, second]
          .map((cut) => cut % (raised.length + 1))
          .toSorted((left, right) => left - right);
        const [from = 0, to = 0] = cuts;
        const pieces = [
          raised.slice(0, from),
          raised.slice(from, to),
          raised.slice(to),
        ].filter((piece) => piece !== "");
        fc.pre(
          cuts.every(
            (cut) => !canChangeMeaning(raised.slice(0, cut), raised.slice(cut)),
          ) &&
            (pieces.length === 1 ||
              !pieces.some((piece) => /^\s*\(.*\)\s*$/u.test(piece))),
        );
        const read = (parts: readonly string[]) =>
          flattenInlineText([line(base), ...parts.map(superscript)], "law");
        expect(read(pieces)).toBe(read([raised]));
      },
    ),
  );
});

test("inline/scripts two powers side by side keep a mark each", async () => {
  const signed = fc.constantFrom(...PRINTED_SIGNS);
  const space = fc.constantFrom("", " ");
  const number = fc.constantFrom("1", "3", "12", "0,5", "2.65");
  await assertProperty(
    "inline/scripts two powers side by side keep a mark each",
    fc.property(
      fc.constantFrom("10", "m", "kg", "%", "(a)"),
      fc.tuple(signed, space, number),
      fc.boolean(),
      fc.tuple(signed, space, number),
      (base, first, isCut, second) => {
        // Only the first may be cut behind its sign: a sign raised by itself
        // behind a number may as well be the dash of a range ("2", "-", "3").
        const pieces = [
          ...(isCut ? [first[0], `${first[1]}${first[2]}`] : [first.join("")]),
          second.join(""),
        ];
        expect(
          flattenInlineText([line(base), ...pieces.map(superscript)], "law"),
        ).toBe(
          `${base}^${signOf(first[0])}${first[2]}^${signOf(second[0])}${second[2]}`,
        );
      },
    ),
  );
});

test.each([
  [["1"]],
  [["1", "4"]],
  [["12", "3"]],
  [["1", "2", "3"]],
  [["1", "2", "3", "4"]],
])("plain digits raised in pieces are one number: %j", (pieces) => {
  for (const base of ["10", "477", "art. 5"]) {
    expect(
      flattenInlineText(
        [line(base), ...pieces.map((piece) => superscript(piece))],
        "law",
      ),
    ).toBe(`${base}^${pieces.join("")}`);
  }
});

test("two numbers raised after a word or a plain bracket stay as they are printed", () => {
  // 32022R1104 SK calls its notes "2,6" without a mark in the structure.
  for (const [base, text] of [
    ["mastných kyselín", "2,6"],
    ["(see below)", "1,2"],
    ["podle § 5 zákona", "1.2"],
  ] as const) {
    const nodes: Inline[] = [{ type: "text", text: base }, superscript(text)];
    expect(flattenInlineText(nodes, "law")).toBe(base + text);
    expect(flattenInlineText(nodes, "search")).toBe(base + text);
  }
});

test("a raised link to a note is a call in law text, never a power", () => {
  const call: Inline = {
    type: "link",
    href: "#note-E0002",
    children: [superscript("(2)")],
  };
  const raisedLink: Inline = {
    type: "superscript",
    children: [
      {
        type: "link",
        href: "https://example.test/act#note-2",
        children: [{ type: "text", text: "2" }],
      },
    ],
  };
  const elsewhere: Inline = {
    type: "link",
    href: "#art_2",
    children: [superscript("2")],
  };
  for (const [node, law, search] of [
    [call, "Nr. 1782/2003 (2)", "Nr. 1782/2003(2)"],
    [raisedLink, "Nr. 1782/2003 2", "Nr. 1782/2003^2"],
    [elsewhere, "Nr. 1782/2003^2", "Nr. 1782/2003^2"],
  ] as const) {
    const nodes: Inline[] = [{ type: "text", text: "Nr. 1782/2003" }, node];
    expect(flattenInlineText(nodes, "law")).toBe(law);
    expect(flattenInlineText(nodes, "search")).toBe(search);
  }
});

const subscript = (text: string): Inline => ({
  type: "subscript",
  children: [{ type: "text", text }],
});
const noteMark = (text: string): Inline => ({
  type: "superscript",
  role: "note-mark",
  children: [{ type: "text", text }],
});
const line = (text: string): Inline => ({ type: "text", text });
const linked = (child: Inline): Inline => ({
  type: "link",
  href: "#art_2",
  children: [child],
});

test.each<[string, Inline[], string]>([
  [
    "a decimal power in pieces",
    [line("10"), superscript("0"), superscript(","), superscript("02")],
    "10^0,02",
  ],
  [
    "a power in pieces of one raised sign",
    [
      line("10"),
      {
        type: "superscript",
        children: [
          line("0,02"),
          line("·(450-"),
          { type: "italic", children: [line("λ")] },
          line(")"),
        ],
      },
    ],
    "10^0,02·(450-λ)",
  ],
  [
    "a sign and its number in two wrappers",
    [
      line("10"),
      { type: "bold", children: [superscript("-")] },
      { type: "italic", children: [superscript("6")] },
      line(" m"),
    ],
    "10^-6 m",
  ],
  [
    "a charge behind a lowered number",
    [line("CO"), subscript("3"), superscript("2"), superscript("-")],
    "CO3^2-",
  ],
  [
    "a lowered number behind a raised one",
    [line("x"), superscript("2"), subscript("1")],
    "x2_1",
  ],
  [
    "a power of a power",
    [
      line("10"),
      { type: "superscript", children: [line("2"), superscript("3")] },
    ],
    "10^2^3",
  ],
  [
    "a power that goes on behind its own power",
    [
      line("10"),
      {
        type: "superscript",
        children: [line("2"), superscript("3"), line("4")],
      },
    ],
    "10^2^3 4",
  ],
  [
    "a number behind a power",
    [line("10"), superscript("3"), line("5")],
    "10^3 5",
  ],
  [
    "a number behind a formula",
    [line("CO"), subscript("2"), line("5 %")],
    "CO2 5 %",
  ],
  [
    "a note beside a power",
    [line("10"), superscript("6"), noteMark("7")],
    "10^6 7",
  ],
  [
    "a note raised together with a power",
    [line("10"), { type: "superscript", children: [line("6"), noteMark("7")] }],
    "10^6 7",
  ],
  [
    "a number behind a note",
    [line("2026"), noteMark("3"), line("5")],
    "2026 3 5",
  ],
  [
    "a number raised in two digits",
    [line("art. 477"), superscript("1"), superscript("4"), line(" § 2")],
    "art. 477^14 § 2",
  ],
  [
    "a number raised in two digits under one link",
    [
      {
        type: "link",
        href: "https://example.org/",
        children: [line("art. 477"), superscript("1"), superscript("4")],
      },
    ],
    "art. 477^14",
  ],
  [
    "a note of two digits in its bracket",
    [line("height ("), superscript("1"), superscript("4"), line("): ")],
    "height (14): ",
  ],
  [
    "a note of two digits in wrappers of their own",
    [
      { type: "bold", children: [line("acids"), superscript("2")] },
      superscript("6"),
    ],
    "acids26",
  ],
  [
    "two raised digits of which the second has a link of its own",
    [line("acids"), superscript("2"), linked(superscript("6"))],
    "acids2^6",
  ],
  [
    "two raised digits of which the first has a link of its own",
    [line("10"), linked(superscript("2")), superscript("6")],
    "10^2^6",
  ],
  [
    "a raised digit that holds a link",
    [
      line("10"),
      superscript("2"),
      { type: "superscript", children: [linked(line("6"))] },
    ],
    "10^2^6",
  ],
  [
    "two raised digits of which one is a note",
    [line("10"), superscript("2"), noteMark("6")],
    "10^2 6",
  ],
  [
    "an index and a note that closes with its bracket",
    [line("Art. 22"), superscript("1"), linked(superscript("7)")), line(".")],
    "Art. 22^1^7).",
  ],
  [
    "three raised digits",
    [line("10"), superscript("1"), superscript("2"), superscript("3")],
    "10^123",
  ],
  [
    "raised numbers of more than one digit",
    [line("10"), superscript("12"), superscript("3")],
    "10^123",
  ],
  [
    "raised digits with a space between",
    [line("10"), superscript("1"), line(" "), superscript("2")],
    "10^1 ^2",
  ],
  [
    "raised digits with an empty link between",
    [line("10"), superscript("1"), linked(line("")), superscript("2")],
    "10^12",
  ],
  [
    "raised digits with a page break between",
    [
      line("10"),
      superscript("1"),
      { type: "page-anchor", label: "2" },
      superscript("2"),
    ],
    "10^1^2",
  ],
  [
    "raised digits with a comma between",
    [line("10"), superscript("1"), line(","), superscript("2")],
    "10^1,2",
  ],
  [
    "two lowered digits",
    [line("x1"), subscript("2"), subscript("3")],
    "x1_2_3",
  ],
  [
    "a raised and a lowered digit",
    [line("x1"), superscript("2"), subscript("3")],
    "x1^2_3",
  ],
  [
    "a decimal power and the word raised behind it",
    [
      line("2 × 10"),
      superscript("0,1 L"),
      { type: "subscript", children: [line("WA")] },
      line("shutting"),
    ],
    "2 × 10^0,1 LWAshutting",
  ],
  [
    "a decimal power cut behind its first decimal",
    [line("10"), superscript("0"), superscript(",0"), superscript("2")],
    "10^0,02",
  ],
  [
    "a number and the letter raised beside it",
    [line("art. 18"), superscript("3"), superscript("a"), line(" § 1")],
    "art. 18^3a § 1",
  ],
  ["a unit", [line("5 m"), superscript("2"), line(" and")], "5 m2 and"],
])("law text reads %s", (_, nodes, law) => {
  expect(flattenInlineText(nodes, "law")).toBe(law);
});

const noteLink = (...children: Inline[]): Inline => ({
  type: "link",
  href: "#note-14",
  children,
});

test.each<[string, Inline[], string]>([
  [
    "behind a word",
    [line("height"), noteLink(superscript("1"), superscript("4")), line(" m")],
    "height14 m",
  ],
  [
    "behind a number",
    [line("art. 5"), noteLink(superscript("1"), superscript("4"))],
    "art. 5 14",
  ],
  [
    "in bold",
    [
      line("art. 5"),
      noteLink(
        { type: "bold", children: [superscript("1")] },
        { type: "bold", children: [superscript("4")] },
      ),
    ],
    "art. 5 14",
  ],
  [
    "in brackets of the link",
    [
      line("art. 5"),
      noteLink(line("("), superscript("1"), superscript("4"), line(")")),
    ],
    "art. 5(14)",
  ],
  [
    "in three pieces",
    [line("art. 5"), noteLink(...["1", "0", "2"].map(superscript))],
    "art. 5 102",
  ],
  [
    "with a number behind it",
    [line("art. 5"), noteLink(superscript("1"), superscript("4")), line("6")],
    "art. 5 14 6",
  ],
])(
  "a note printed in pieces inside one link is one note %s",
  (_, nodes, law) => {
    expect(flattenInlineText(nodes, "law")).toBe(law);
  },
);

test("the stored search text keeps its reading of note marks in one link", () => {
  const nodes = [line("art. 5"), noteLink(noteMark("1"), noteMark("4"))];
  expect(flattenInlineText(nodes, "law")).toBe("art. 5 14");
  expect(flattenInlineText(nodes)).toBe("art. 5 1 4");
});

test("two note links side by side stay two notes", () => {
  expect(
    flattenInlineText(
      [line("art. 5"), noteLink(superscript("1")), noteLink(superscript("4"))],
      "law",
    ),
  ).toBe("art. 5 1 4");
});

test("inline/scripts a note link is one note, however it is cut", async () => {
  const digits = fc.array(fc.constantFrom("1", "4", "20"), {
    minLength: 1,
    maxLength: 4,
  });
  const notes = fc.array(fc.tuple(digits, fc.boolean()), {
    minLength: 1,
    maxLength: 3,
  });
  await assertProperty(
    "inline/scripts a note link is one note, however it is cut",
    fc.property(notes, fc.constantFrom("5", "m"), (calls, before) => {
      const inlines = [
        line(before),
        ...calls.map(([pieces, isBold]) =>
          noteLink(
            ...pieces.map((piece): Inline =>
              isBold
                ? { type: "bold", children: [superscript(piece)] }
                : superscript(piece),
            ),
          ),
        ),
        line("7"),
      ];
      const numbers = [
        before,
        ...calls.map(([pieces]) => pieces.join("")),
        "7",
      ];
      const offsets: number[] = [];
      const law = flattenInlineText(inlines, "law", offsets);
      expect(law).toBe(numbers.join(" ").replace(/^m /u, "m"));
      const rendered = flattenInlineText(inlines, "rendered");
      for (const [index, character] of [...law.matchAll(/\S/gu)].map(
        (match) => [match.index, match[0]] as const,
      )) {
        expect(rendered[offsets[index] ?? index]).toBe(character);
      }
    }),
  );
});

test.each<[string, string[], string]>([
  ["5 m", ["2", "1"], "5 m2 1"],
  ["5 m", ["3", "1"], "5 m3 1"],
  ["12 m", ["2", "1"], "12 m2 1"],
  ["5 cm", ["4", "1"], "5 cm4 1"],
  ["5 mm", ["4", "1"], "5 mm4 1"],
  ["5 m", ["4", "1"], "5 m4 1"],
  ["5 km", ["2", "1"], "5 km2 1"],
  ["5 m", ["2", "12"], "5 m2 12"],
  ["5 m", ["2", "1)"], "5 m2 1)"],
  ["mg/m", ["3", "(5)"], "mg/m3 (5)"],
  ["m", ["2", "1"], "m2 1"],
  ["5 m/s", ["2", "1"], "5 m/s2 1"],
  ["5 kg/m", ["3", "1"], "5 kg/m3 1"],
  ["5 N.m", ["2", "1"], "5 N.m2 1"],
  ["5 N·m", ["2", "1"], "5 N·m2 1"],
  ["5 s", ["2", "1"], "5 s2 1"],
  ["5 m/s", ["3", "1"], "5 m/s3 1"],
  ["5 s", ["-", "1", "1"], "5 s^-1 1"],
  ["5 s", ["-1", "1"], "5 s^-1 1"],
  ["5 m", ["-", "3", "1"], "5 m^-3 1"],
  ["5 m", ["-3", "1"], "5 m^-3 1"],
  ["5 m", ["\u2212", "3", "1"], "5 m^-3 1"],
  ["5 m", ["\u22123", "1"], "5 m^-3 1"],
  ["5 m", ["–", "3", "1"], "5 m^-3 1"],
  ["5 m", ["–3", "1"], "5 m^-3 1"],
  ["5 kg·m", ["-", "3", "1"], "5 kg·m^-3 1"],
  ["5 kg·m", ["-3", "1"], "5 kg·m^-3 1"],
])(
  "a raised digit behind the power of a unit is a note: %s %j",
  (base, pieces, law) => {
    const nodes = [line(base), ...pieces.map(superscript)];
    const offsets: number[] = [];
    expect(flattenInlineText(nodes, "law", offsets)).toBe(law);
    const rendered = flattenInlineText(nodes, "rendered");
    expect(rendered[offsets.at(-1) ?? -1]).toBe(rendered.at(-1));
    const inBold = [
      line(base),
      ...pieces.map((piece): Inline => ({
        type: "bold",
        children: [superscript(piece)],
      })),
    ];
    expect(flattenInlineText(inBold, "law")).toBe(law);
  },
);

test.each<[string, string[], string]>([
  ["5 kg", ["1", "4"], "5 kg14"],
  ["5 m", ["1", "4"], "5 m14"],
  ["50 km/h", ["2", "1"], "50 km/h21"],
  ["čl. 5 písm. m", ["1", "4"], "čl. 5 písm. m14"],
  ["čl. 5 písm. m", ["2", "1"], "čl. 5 písm. m21"],
  ["§ 5 lit.m", ["2", "1"], "§ 5 lit.m21"],
  ["5 items", ["2", "1"], "5 items21"],
  ["height (", ["2", "1"], "height (21"],
  ["10", ["-", "1", "2"], "10^-12"],
])(
  "two raised digits behind what has no such power are one number: %s %j",
  (base, pieces, law) => {
    expect(
      flattenInlineText([line(base), ...pieces.map(superscript)], "law"),
    ).toBe(law);
  },
);

test.each<[string, Inline[], string]>([
  [
    "a bracket beside a raised digit",
    [line("477"), superscript("(1)"), superscript("4")],
    "477^(1) 4",
  ],
  [
    "a raised digit beside a bracket",
    [line("477"), superscript("4"), superscript("(1)")],
    "477^4^(1)",
  ],
  [
    "a bracket in three pieces",
    [line("477"), ...["(", "14", ")"].map(superscript)],
    "477^(14)",
  ],
  [
    "an empty note mark between two digits",
    [line("10"), superscript("1"), noteMark(""), superscript("2")],
    "10^12",
  ],
  [
    "an empty note link between two digits",
    [line("10"), superscript("1"), noteLink(line("")), superscript("2")],
    "10^12",
  ],
  [
    "an empty raised note link between two digits",
    [line("10"), superscript("1"), noteLink(superscript("")), superscript("2")],
    "10^12",
  ],
  [
    "a no-break space between two digits",
    [line("477"), superscript("1"), line("\u00A0"), superscript("4")],
    "477^1\u00A0^4",
  ],
  [
    "a raised no-break space between two digits",
    [line("477"), superscript("1"), superscript("\u00A0"), superscript("4")],
    "477^1\u00A0^4",
  ],
  [
    "a space that ends the first piece",
    [line("477"), superscript("1 "), superscript("4")],
    "477^1 ^4",
  ],
  [
    "a space that opens the second piece",
    [line("477"), superscript("1"), superscript(" 4")],
    "477^1 ^4",
  ],
  [
    "a character without width between two digits",
    [line("477"), superscript("1"), line("\u200B"), superscript("4")],
    "477^1\u200B4",
  ],
  [
    "two digits behind a note",
    [line("10"), noteMark("3"), superscript("1"), superscript("4")],
    "10 3^14",
  ],
  [
    "two digits before a note",
    [line("10"), superscript("1"), superscript("4"), noteMark("3")],
    "10^14 3",
  ],
  [
    "a note link in bold inside a raised sign",
    [
      line("10"),
      {
        type: "superscript",
        children: [{ type: "bold", children: [noteLink(line("3"))] }],
      },
    ],
    "10 3",
  ],
  [
    "a space behind a decimal piece",
    [line("10"), superscript(",0 "), superscript("2")],
    "10^,0 ^2",
  ],
  [
    "a space before the digit behind a decimal piece",
    [line("10"), superscript(",0"), superscript(" 2")],
    "10^,0 ^2",
  ],
  [
    "a note link raised together with a power",
    [
      line("10"),
      { type: "superscript", children: [line("6"), noteLink(line("7"))] },
    ],
    "10^6 7",
  ],
])("law text reads %s", (_, nodes, law) => {
  expect(flattenInlineText(nodes, "law")).toBe(law);
});

test.each<[string, Inline[], string, string]>([
  [
    "two raised digits",
    [line("477"), superscript("1"), superscript("4")],
    "477^14",
    "47714",
  ],
  [
    "a power of a unit and a note",
    [line("5 m"), superscript("2"), superscript("1")],
    "5 m21",
    "5 m21",
  ],
  [
    "a decimal power in pieces",
    [line("10"), superscript("0"), superscript(","), superscript("02")],
    "10^0,02",
    "100,02",
  ],
  [
    "a signed power in pieces",
    [line("10"), superscript("-"), superscript("6")],
    "10-6",
    "10-6",
  ],
  [
    "a bracket beside a raised digit",
    [line("477"), superscript("(1)"), superscript("4")],
    "477(1)4",
    "477(1)4",
  ],
  [
    "a no-break space between two digits",
    [line("477"), superscript("1"), line("\u00A0"), superscript("4")],
    "477^1\u00A04",
    "4771\u00A04",
  ],
  [
    "a note in pieces inside one link",
    [line("art. 5"), noteLink(superscript("1"), superscript("4"))],
    "art. 5^14",
    "art. 514",
  ],
  [
    "a number behind a power",
    [line("10"), superscript("3"), line("5")],
    "10^35",
    "1035",
  ],
])(
  "the stored readings of %s stay as they were",
  (_, nodes, search, rendered) => {
    expect(flattenInlineText(nodes)).toBe(search);
    expect(flattenInlineText(nodes, "search")).toBe(search);
    expect(flattenInlineText(nodes, "validation")).toBe(rendered);
    expect(flattenInlineText(nodes, "rendered")).toBe(rendered);
  },
);

test("inline/scripts what prints nothing changes nothing in law text", async () => {
  const text = fc.constantFrom(
    "1",
    "4",
    "20",
    "0",
    ",0",
    "-",
    "5 m",
    "2",
    "(1)",
    " ",
  );
  const node = fc.oneof(
    { weight: 2, arbitrary: text.map(line) },
    { weight: 4, arbitrary: text.map(superscript) },
    { weight: 1, arbitrary: text.map(subscript) },
    { weight: 1, arbitrary: fc.constantFrom("3", "14").map(noteMark) },
    {
      weight: 1,
      arbitrary: fc
        .array(fc.constantFrom("1", "4"), { minLength: 1, maxLength: 3 })
        .map((pieces) => noteLink(...pieces.map(superscript))),
    },
  );
  const nothing = fc.constantFrom<Inline>(
    line(""),
    line("\u200B"),
    superscript(""),
    superscript("\u2060"),
    subscript(""),
    noteMark(""),
    noteMark("\u200B"),
    noteLink(),
    noteLink(superscript("")),
    linked(line("")),
    { type: "bold", children: [] },
  );
  const nodes = fc.array(fc.tuple(node, fc.option(nothing)), {
    minLength: 1,
    maxLength: 6,
  });
  await assertProperty(
    "inline/scripts what prints nothing changes nothing in law text",
    fc.property(nodes, (list) => {
      const plain = list.map(([inline]) => inline);
      const mixed = list.flatMap(([inline, empty]) =>
        empty === null ? [inline] : [inline, empty],
      );
      const visible = (value: string) =>
        value.replaceAll(/\u200B|\u2060/gu, "");
      expect(visible(flattenInlineText(mixed, "law"))).toBe(
        flattenInlineText(plain, "law"),
      );
    }),
  );
});

test("a signed digit behind any other letter takes no second digit", () => {
  expect(
    flattenInlineText(
      [line("5 W/K"), ...["-", "1", "4"].map(superscript)],
      "law",
    ),
  ).toBe("5 W/K^-1^4");
});

test.each(["nm", "\u00B5m", "\u03BCm", "mm", "cm", "dm", "m", "km", "s"])(
  "a raised digit behind a power of %s is a note, whatever stands before the unit",
  (unit) => {
    const read = (before: string, power: string) =>
      flattenInlineText(
        [line(`${before}${unit}`), superscript(power), superscript("1")],
        "law",
      );
    for (const before of ["5 ", "W/", "N·", "N⋅", "N×", "N∙", "N•", "N*"]) {
      for (const power of ["2", "3", "4"]) {
        expect(read(before, power)).toBe(`${before}${unit}${power} 1`);
      }
      for (const power of ["1", "5", "6", "7", "8", "9"]) {
        expect(read(before, power)).toBe(`${before}${unit}${power}1`);
      }
    }
  },
);

test.each(["\u200B", "\u200C", "\u200D", "\u2060", "\uFEFF"])(
  "the character without width %j changes nothing in law text",
  (nothing) => {
    const read = (nodes: Inline[]) =>
      flattenInlineText(nodes, "law").replaceAll(nothing, "");
    const two = [superscript("1"), superscript("4")];
    expect(
      read([line("477"), superscript("1"), line(nothing), superscript("4")]),
    ).toBe("477^14");
    expect(read([line(`477${nothing}`), ...two])).toBe("477^14");
    expect(
      read([line("477"), superscript(`1${nothing}`), superscript("4")]),
    ).toBe("477^14");
  },
);

test("a number raised within a lowered sign is no note behind a unit", () => {
  const within: Inline = { type: "subscript", children: [superscript("1")] };
  expect(
    flattenInlineText([line("5 m"), superscript("2"), within], "law"),
  ).toBe("5 m2^1");
});

test("known limit: a year with two bare notes of one digit reads as one number", () => {
  expect(
    flattenInlineText(
      [line("2026"), superscript("3"), superscript("4")],
      "law",
    ),
  ).toBe("2026^34");
});

/** Every printed character, its height and the piece it is printed in. */
const printedCharacters = (nodes: readonly Inline[]) => {
  const printed: {
    character: string;
    height: string;
    piece: number;
    /** Every script and link around it, and whether its piece holds more. */
    around: string;
    isWhole: boolean;
  }[] = [];
  let elements = 0;
  type Place = {
    height: string;
    piece: number;
    around: string;
    isWhole: boolean;
    /** The note link around a line, whose raised pieces are one note. */
    noteLink: number | null;
    isNote: boolean;
  };
  const isPlain = (inner: readonly Inline[]): boolean =>
    inner.every(
      (node) =>
        node.type === "text" ||
        (node.type === "bold" && isPlain(node.children)),
    );
  const isToNote = (child: Inline) =>
    child.type === "link" && child.href.startsWith("#note-");
  const isNoteAlone = (child: Inline): boolean =>
    isToNote(child) ||
    (hasInlineChildren(child) &&
      child.children.length === 1 &&
      child.children.every(isNoteAlone));
  const noteAt = (piece: number, around: string): Place => ({
    height: `note ${piece}`,
    piece,
    around,
    isWhole: false,
    noteLink: null,
    isNote: true,
  });
  const visit = (children: readonly Inline[], place: Place) => {
    for (const child of children) {
      if (child.type === "text") {
        const { around, height, isWhole, piece } = place;
        for (const character of child.text) {
          printed.push({ character, height, piece, around, isWhole });
        }
        continue;
      }
      if (!hasInlineChildren(child)) {
        continue;
      }
      if (child.type === "bold" || place.isNote) {
        visit(child.children, place);
        continue;
      }
      elements += 1;
      const around = `${place.around}/${elements}`;
      if (child.type === "link") {
        const isNested = isToNote(child) && place.height !== "line";
        visit(
          child.children,
          isNested
            ? noteAt(elements, around)
            : {
                ...place,
                around,
                isWhole: false,
                noteLink: isToNote(child) ? elements : place.noteLink,
              },
        );
        continue;
      }
      if (
        child.type === "superscript" &&
        (child.role === "note-mark" ||
          place.noteLink !== null ||
          isNoteAlone(child))
      ) {
        visit(child.children, noteAt(place.noteLink ?? elements, around));
        continue;
      }
      visit(child.children, {
        ...place,
        height: `${place.height}/${child.type}`,
        piece: elements,
        around,
        isWhole: child.type === "superscript" && isPlain(child.children),
      });
    }
  };
  visit(nodes, {
    height: "line",
    piece: 0,
    around: "",
    isWhole: false,
    noteLink: null,
    isNote: false,
  });
  return printed;
};

type Printed = ReturnType<typeof printedCharacters>;

/** The raised whole number printed alone in its piece at `index`, if any. */
const numberAt = (printed: Printed, index: number) => {
  const here = printed[index];
  if (here === undefined || !here.isWhole) {
    return null;
  }
  const text = printed
    .filter(({ piece }) => piece === here.piece)
    .map(({ character }) => character)
    .join("");
  const parent = here.around.replace(/\/\d+$/u, "");
  return /^\p{Nd}+$/u.test(text) ? { text, parent } : null;
};

/** Whether the digits at `index` and behind it belong to one number. */
const isOneNumber = (printed: Printed, index: number): boolean => {
  const here = printed[index];
  const next = printed[index + 1];
  if (here === undefined || here.piece === next?.piece) {
    return here !== undefined;
  }
  let start = index;
  while (printed[start - 1]?.piece === here.piece) {
    start -= 1;
  }
  if (
    here.height === next?.height &&
    /[.,]/u.test(printed[start]?.character ?? "")
  ) {
    return true;
  }
  const first = numberAt(printed, index);
  const second = numberAt(printed, index + 1);
  // A sign raised with the pair makes its first digit the power of a letter.
  let sign = index - 1;
  while (
    printed[sign]?.character === " " &&
    printed[sign]?.height === here.height
  ) {
    sign -= 1;
  }
  let base = sign - 1;
  while (printed[base]?.character === " ") {
    base -= 1;
  }
  if (
    printed[sign]?.height === here.height &&
    /\p{Dash}/u.test(printed[sign]?.character ?? "") &&
    printed[base]?.character === "m"
  ) {
    return false;
  }
  return first !== null && second !== null && first.parent === second.parent;
};

test("inline/scripts only digits of one printed number touch", async () => {
  const text = fc
    .constantFrom(
      "1",
      "20",
      "0",
      ",",
      ",0",
      "0,5",
      "-",
      "– 6",
      " ",
      "m",
      "(",
      ")",
      "",
    )
    .map(line);
  const wrapped = (children: fc.Arbitrary<Inline[]>) =>
    fc.oneof(
      { weight: 4, arbitrary: text },
      {
        weight: 3,
        arbitrary: children.map((nodes): Inline => ({
          type: "superscript",
          children: nodes,
        })),
      },
      {
        weight: 2,
        arbitrary: children.map((nodes): Inline => ({
          type: "subscript",
          children: nodes,
        })),
      },
      {
        weight: 1,
        arbitrary: children.map((nodes): Inline => ({
          type: "bold",
          children: nodes,
        })),
      },
      {
        weight: 1,
        arbitrary: fc
          .tuple(fc.constantFrom("#art_2", "#note-3"), children)
          .map(([href, nodes]): Inline => ({
            type: "link",
            href,
            children: nodes,
          })),
      },
      { weight: 1, arbitrary: fc.constantFrom("3", "4)").map(noteMark) },
    );
  const list = (node: fc.Arbitrary<Inline>) =>
    fc.array(node, { minLength: 1, maxLength: 4 });
  const nodes = list(wrapped(list(wrapped(list(text)))));
  await assertProperty(
    "inline/scripts only digits of one printed number touch",
    fc.property(nodes, (inlines) => {
      const printed = printedCharacters(inlines);
      const rendered = printed.map(({ character }) => character).join("");
      expect(flattenInlineText(inlines, "rendered")).toBe(rendered);
      const offsets: number[] = [];
      const law = flattenInlineText(inlines, "law", offsets);
      expect(flattenInlineText(inlines, "law")).toBe(law);
      const digitsAt = (value: string) =>
        [...value.matchAll(/\p{Nd}/gu)].map(({ index }) => index);
      const from = digitsAt(rendered);
      const to = digitsAt(law);
      expect(to.map((index) => law[index])).toEqual(
        from.map((index) => rendered[index]),
      );
      if (offsets.length > 0) {
        expect(to.map((index) => offsets[index])).toEqual(from);
      } else {
        expect(law).toBe(rendered);
      }
      for (const [order, start] of from.entries()) {
        if (from[order + 1] !== start + 1) {
          continue;
        }
        const isJoined = (to[order + 1] ?? 0) === (to[order] ?? 0) + 1;
        expect(isJoined).toBe(isOneNumber(printed, start));
      }
    }),
  );
});

test("law text keeps the spacing its block was stored with around a power", () => {
  const inlines: Inline[] = [
    { type: "text", text: "Súd j e p o v i n n ý merať 10" },
    { type: "superscript", children: [{ type: "text", text: "25" }] },
    { type: "text", text: " Bq." },
  ];
  const readings = (["published", "word-evidence"] as const).map((reading) =>
    projectBlockText(
      { inlines, plainText: projectPlainText(inlines, reading) },
      "law",
    ),
  );
  expect(readings).toEqual([
    "Súd jepovinný merať 10^25 Bq.",
    "Súd j e p o v i n n ý merať 10^25 Bq.",
  ]);
  expect(
    projectBlockText({ inlines, plainText: "An older reading." }, "law"),
  ).toBe("Súd jepovinný merať 10^25 Bq.");
});
