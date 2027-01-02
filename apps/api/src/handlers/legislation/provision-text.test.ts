import { describe, expect, test } from "bun:test";

import { type Block, projectPlainText } from "@stll/legal-ast/document-ast";
import {
  section5Filed,
  section5Text,
  section5Unfiled,
} from "@stll/legal-ast/fixtures/cz-435-2004-section-5";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import {
  E_SBIRKA_ANCHORS,
  PL_SEJM_ANCHORS,
  SLOV_LEX_ANCHORS,
} from "@stll/legal-ast/statute-anchor-scheme";
import { textGapInline } from "@stll/legal-ast/text-gap";

import {
  everyPrintedReading,
  extractProvisionText as extractProvisionTextOn,
  readProvision as readProvisionOn,
} from "@/api/handlers/legislation/provision-text";
import { LIMITS } from "@/api/lib/limits";

/** A day for statutes that print one wording of each provision. */
const ANY_DAY = "2026-01-01";

type Statute = Parameters<typeof readProvisionOn>[0];

const readProvision = (statute: Statute, anchorId: string) => {
  const read = readProvisionOn(statute, { anchorId, day: ANY_DAY });
  return read.type === "found" ? read.reading : null;
};

const extractProvisionText = (statute: Statute, anchorId: string) =>
  extractProvisionTextOn(statute, { anchorId, day: ANY_DAY });

/** Written as an escape so the fixture text is unambiguous in review. */
const SECTION_SIGN = "\u00a7";

const heading = (anchorId: string, level: 1 | 2 | 3, text: string): Block => ({
  id: `h-${anchorId}`,
  anchorId,
  type: "heading",
  level,
  inlines: [{ type: "text", text }],
  plainText: text,
});

const paragraph = (anchorId: string, text: string): Block => ({
  id: `p-${anchorId}`,
  anchorId,
  type: "paragraph",
  inlines: [{ type: "text", text }],
  plainText: text,
});

/** Blocks read in e-Sbírka's grammar, whose anchors nest on `-`. */
const czech = (blocks: readonly Block[]) => ({
  blocks,
  scheme: E_SBIRKA_ANCHORS,
});

const blocks: Block[] = [
  heading("chapter-1", 1, "Chapter I"),
  paragraph("intro", "Introductory note."),
  heading("sec-1", 2, "Section 1"),
  paragraph("sec-1-1", "First rule."),
  heading("sec-1-a", 3, "Section 1a"),
  paragraph("sec-1-a-1", "Nested rule."),
  heading("sec-2", 2, "Section 2"),
  paragraph("sec-2-1", "Second rule."),
  heading("chapter-2", 1, "Chapter II"),
  paragraph("chapter-2-1", "Rule of the next chapter."),
];

describe("a provision printed in the wording that ends and the one that begins", () => {
  const statuteTurningOn = (date: string | null): Statute => {
    const until = heading("arti_65", 2, "Art. 65.");
    const from = heading("arti_65~2", 2, "Art. 65.");
    if (until.type !== "heading" || from.type !== "heading") {
      throw new Error("expected headings");
    }
    return {
      scheme: PL_SEJM_ANCHORS,
      blocks: [
        { ...until, wording: { type: "until", date } },
        paragraph("arti_65-para_1", "Old rule."),
        paragraph("arti_65-para_2", "Old exception."),
        { ...from, wording: { type: "from", date } },
        paragraph("arti_65~2-para_1", "New rule."),
        heading("arti_650", 2, "Art. 650."),
        paragraph("arti_650-para_1", "Another article."),
      ],
    };
  };
  const statute = statuteTurningOn("2029-10-01");
  const textOn = (day: string, anchorId: string) =>
    extractProvisionTextOn(statute, { anchorId, day });

  test("the number reads the old wording up to the day before the change", () => {
    expect(textOn("2029-09-30", "arti_65")).toBe(
      "Art. 65.\nOld rule.\nOld exception.",
    );
    expect(textOn("2029-09-30", "arti_65-para_1")).toBe("Old rule.");
  });

  test("the number reads the new wording from the day of the change", () => {
    expect(textOn("2029-10-01", "arti_65")).toBe("Art. 65.\nNew rule.");
    expect(textOn("2029-10-01", "arti_65-para_1")).toBe("New rule.");
  });

  test("a subdivision the change removed is absent from that day", () => {
    expect(textOn("2029-10-01", "arti_65-para_2")).toBeNull();
  });

  test("an unstated date keeps both wordings, and settles on neither", () => {
    expect(
      extractProvisionTextOn(statuteTurningOn(null), {
        anchorId: "arti_65",
        day: "2099-01-01",
      }),
    ).toBe("Art. 65.\nOld rule.\nOld exception.\nArt. 65.\nNew rule.");
    expect(
      readProvisionOn(statuteTurningOn(null), {
        anchorId: "arti_65",
        day: "2099-01-01",
      }),
    ).toMatchObject({
      type: "undetermined",
      reason: "wording_date_unknown",
      printed: [
        { wording: { type: "until", date: null } },
        { wording: { type: "from", date: null } },
      ],
    });
  });

  test("the new wording stays readable by its own anchor before its day", () => {
    expect(textOn("2029-09-30", "arti_65~2")).toBe("Art. 65.\nNew rule.");
  });

  test("an article whose number merely starts the same is left alone", () => {
    expect(textOn("2029-10-01", "arti_650")).toBe(
      "Art. 650.\nAnother article.",
    );
  });
});

describe("extractProvisionText", () => {
  test("a cited paragraph reads through its unnumbered wording to the next one", () => {
    const section = [
      heading("par_185", 2, "Section 185"),
      paragraph("par_185-odst_1", "(1) Whoever acts,"),
      paragraph("frag_149950285", "whoever compels,"),
      paragraph("frag_149950289", "shall be punished."),
      paragraph("par_185-odst_2", "(2) Preparation is punishable."),
    ];
    expect(extractProvisionText(czech(section), "par_185-odst_1")).toBe(
      "(1) Whoever acts,\nwhoever compels,\nshall be punished.",
    );
  });

  test("keeps the provision's own blocks and its nested subdivisions", () => {
    expect(extractProvisionText(czech(blocks), "sec-1")).toBe(
      ["Section 1", "First rule.", "Section 1a", "Nested rule."].join("\n"),
    );
  });

  test("stops at the next heading of the same level", () => {
    expect(extractProvisionText(czech(blocks), "sec-1")).not.toContain(
      "Second rule.",
    );
  });

  test("stops at a shallower heading", () => {
    // The fixture closes with a level-1 heading, so a rule that only stopped
    // at same-level headings would swallow the next chapter.
    expect(extractProvisionText(czech(blocks), "sec-2")).toBe(
      ["Section 2", "Second rule."].join("\n"),
    );
  });

  test("takes everything under a top-level heading", () => {
    const chapter = extractProvisionText(czech(blocks), "chapter-1");

    expect(chapter).toContain("Second rule.");
    expect(chapter).not.toContain("Rule of the next chapter.");
  });

  test("reads an unknown anchor as absent, not as empty", () => {
    expect(extractProvisionText(czech(blocks), "sec-404")).toBeNull();
  });

  test("resolves an unambiguous provision nested under a structural prefix", () => {
    const annexed = [
      heading("annex-cl_7", 2, "Čl. 7"),
      paragraph(
        "annex-cl_7-odst_1",
        "Nedotknutelnost osoby a jejího soukromí je zaručena.",
      ),
      heading("annex-cl_8", 2, "Čl. 8"),
    ];

    expect(extractProvisionText(czech(annexed), "cl_7")).toBe(
      "Čl. 7\nNedotknutelnost osoby a jejího soukromí je zaručena.",
    );
  });

  test("files a subdivision under the longest heading it continues", () => {
    // `sec-1-1` continues `sec-1`, and `sec-1-a-1` continues `sec-1-a`
    // rather than `sec-1`: the document says which heading owns it, whatever
    // separators the heading's own anchor carries.
    expect(extractProvisionText(czech(blocks), "sec-1-1")).toBe("First rule.");
    expect(extractProvisionText(czech(blocks), "sec-1-a-1")).toBe(
      "Nested rule.",
    );
  });

  test("reads an anchor whose provision cannot be located as absent", () => {
    // No heading in this fixture is continued by `sec-9-1`, so nothing files it.
    expect(extractProvisionText(czech(blocks), "sec-9-1")).toBeNull();
  });
});

/**
 * The publisher's own grammar: a provision heading, then the subdivisions
 * filed under it by anchor path. Both spellings are addressable, because both
 * are what a citation names.
 */
const czechBlocks: Block[] = [
  heading("par_1729", 3, `${SECTION_SIGN} 1729`),
  paragraph("par_1729-odst_1", "(1) The engaged persons choose the rite."),
  paragraph("par_1729-odst_2", "(2) Otherwise:"),
  paragraph("par_1729-odst_2-pism_a", "a) the first case,"),
  paragraph("par_1729-odst_2-pism_b", "b) the second case."),
  heading("par_1730", 3, `${SECTION_SIGN} 1730`),
  paragraph("par_1730-odst_1", "(1) The next provision."),
];

describe("extractProvisionText: subdivision anchors", () => {
  test("keeps the whole provision for its heading anchor", () => {
    expect(extractProvisionText(czech(czechBlocks), "par_1729")).toBe(
      [
        `${SECTION_SIGN} 1729`,
        "(1) The engaged persons choose the rite.",
        "(2) Otherwise:",
        "a) the first case,",
        "b) the second case.",
      ].join("\n"),
    );
  });

  test("narrows to one subdivision", () => {
    expect(extractProvisionText(czech(czechBlocks), "par_1729-odst_1")).toBe(
      "(1) The engaged persons choose the rite.",
    );
  });

  test("keeps the subdivisions nested under a cited one", () => {
    // Nesting lives in the anchor path, not in a heading level, and stops
    // before the next sibling paragraph.
    expect(extractProvisionText(czech(czechBlocks), "par_1729-odst_2")).toBe(
      ["(2) Otherwise:", "a) the first case,", "b) the second case."].join(
        "\n",
      ),
    );
  });

  test("reads a subdivision the provision does not carry as absent", () => {
    // Never the provision body instead: that would answer with neighbouring
    // wording under an anchor the consolidation never had.
    expect(
      extractProvisionText(czech(czechBlocks), "par_1729-odst_9"),
    ).toBeNull();
    expect(
      extractProvisionText(czech(czechBlocks), "par_9999-odst_1"),
    ).toBeNull();
  });
});

/**
 * Slov-Lex files subdivisions under the section heading by `.`-joined
 * segments; a segment joins its kind and value with `-`.
 */
const slovakBlocks: Block[] = [
  heading("paragraf-36", 3, `${SECTION_SIGN} 36`),
  paragraph("paragraf-36.odsek-1", "(1) Návrh obsahuje"),
  paragraph("paragraf-36.pismeno-a", "a) označenie súdu,"),
  paragraph("paragraf-36.pismeno-a.bod-1", "1. sídlo súdu,"),
  paragraph("paragraf-36.pismeno-b", "b) označenie účastníkov."),
  heading("paragraf-37", 3, `${SECTION_SIGN} 37`),
  paragraph("paragraf-37.odsek-1", "(1) Ďalšie ustanovenie."),
];

const slovak = { blocks: slovakBlocks, scheme: SLOV_LEX_ANCHORS };

describe("extractProvisionText: Slov-Lex subdivision anchors", () => {
  test("narrows to a cited letter and keeps its points", () => {
    expect(extractProvisionText(slovak, "paragraf-36.pismeno-a")).toBe(
      ["a) označenie súdu,", "1. sídlo súdu,"].join("\n"),
    );
    expect(extractProvisionText(slovak, "paragraf-36.pismeno-a.bod-1")).toBe(
      "1. sídlo súdu,",
    );
  });

  test("keeps the whole provision for its heading anchor", () => {
    expect(extractProvisionText(slovak, "paragraf-36")).toContain(
      "b) označenie účastníkov.",
    );
    expect(extractProvisionText(slovak, "paragraf-36")).not.toContain(
      "Ďalšie ustanovenie.",
    );
  });

  test("reads a malformed or foreign-grammar anchor as absent", () => {
    for (const anchor of [
      // A trailing separator names no subdivision.
      "paragraf-36.",
      // A doubled separator holds an empty step.
      "paragraf-36..pismeno-a",
      // e-Sbírka's separator continues no Slov-Lex path.
      "paragraf-36-pismeno-a",
      // A subdivision the provision does not carry.
      "paragraf-36.pismeno-z",
    ]) {
      expect({ anchor, text: extractProvisionText(slovak, anchor) }).toEqual({
        anchor,
        text: null,
      });
    }
  });

  test("reads a Czech anchor in its own grammar only", () => {
    expect(
      extractProvisionText(
        { blocks: czechBlocks, scheme: SLOV_LEX_ANCHORS },
        "par_1729-odst_1",
      ),
    ).toBeNull();
  });
});

describe("a read of § 5 písm. e) of the Employment Act", () => {
  test("returns the sentence the publisher files under the letter", () => {
    const reading = readProvision(czech(section5Filed), "par_5-pism_e");
    expect(reading?.body.text.endsWith(section5Text.closing)).toBe(true);
    expect(reading?.governing).toEqual([
      {
        anchor: "par_5-frag_6062863",
        position: "lead-in",
        body: { text: section5Text.leadIn, gaps: [] },
      },
    ]);
  });

  test("surfaces an unfiled closing sentence beside the letter instead of dropping it", () => {
    const reading = readProvision(czech(section5Unfiled), "par_5-pism_e");
    expect(reading?.body.text).not.toContain(section5Text.closing);
    expect(reading?.governing).toEqual([
      {
        anchor: "frag_6062863",
        position: "lead-in",
        body: { text: section5Text.leadIn, gaps: [] },
      },
      {
        anchor: "frag_6070235",
        position: "closing",
        body: { text: section5Text.closing, gaps: [] },
      },
    ]);
  });

  test("every block is readable by its own anchor or a unique tail of it", () => {
    for (const stream of [section5Filed, section5Unfiled]) {
      for (const block of stream) {
        const own = readProvision(czech(stream), block.anchorId);
        expect({
          anchor: block.anchorId,
          reads: own?.body.text.includes(block.plainText),
        }).toEqual({
          anchor: block.anchorId,
          reads: true,
        });
      }
    }
    // A link written against the bare publisher id still reaches the filed
    // wording.
    expect(readProvision(czech(section5Filed), "frag_6070235")?.body.text).toBe(
      section5Text.closing,
    );
  });
});

test("governing wording past its bound is flagged, never cut silently", () => {
  const leadIns = Array.from(
    { length: LIMITS.legislationGoverningTextMax + 3 },
    (_, index) =>
      paragraph(`par_9-frag_${String(1000 + index)}`, `Line ${String(index)}`),
  );
  const statute = czech([
    heading("par_9", 2, "§ 9"),
    ...leadIns,
    paragraph("par_9-pism_a", "a) letter"),
  ]);
  const reading = readProvision(statute, "par_9-pism_a");
  expect(reading?.governing).toHaveLength(LIMITS.legislationGoverningTextMax);
  expect(reading?.governingTruncated).toBe(true);
  expect(readProvision(statute, "par_9")?.governingTruncated).toBe(false);
});

test("everyPrintedReading counts each gap once, keeps identical distinct gaps, and excludes printed bodies from otherGaps", () => {
  const titleBlock: Block = {
    id: "h-title",
    anchorId: "title",
    type: "heading",
    level: 1,
    inlines: [
      { type: "text", text: "Act " },
      textGapInline({ kind: "title-page-only" }),
      { type: "text", text: " " },
      textGapInline({ kind: "title-page-only" }),
    ],
    plainText: `Act ${OBJECT_SIGN} ${OBJECT_SIGN}`,
  };
  const untilHeading = heading("arti_65", 2, "Art. 65.");
  const fromHeading = heading("arti_65~2", 2, "Art. 65.");
  if (untilHeading.type !== "heading" || fromHeading.type !== "heading") {
    throw new Error("expected headings");
  }
  const para1New: Block = {
    id: "p-arti_65~2-para_1",
    anchorId: "arti_65~2-para_1",
    type: "paragraph",
    inlines: [
      { type: "text", text: "New rule " },
      textGapInline({ kind: "picture" }),
    ],
    plainText: `New rule ${OBJECT_SIGN}`,
  };
  const statute: Statute = {
    scheme: PL_SEJM_ANCHORS,
    blocks: [
      titleBlock,
      { ...untilHeading, wording: { type: "until", date: null } },
      paragraph("arti_65-para_1", "Old rule."),
      { ...fromHeading, wording: { type: "from", date: null } },
      para1New,
    ],
  };
  const read = readProvisionOn(statute, {
    anchorId: "arti_65",
    day: "2099-01-01",
  });
  expect(read.type).toBe("undetermined");
  const combined = everyPrintedReading(read);
  expect(
    combined?.body.gaps.map(({ anchorId, kind }) => ({ anchorId, kind })),
  ).toEqual([{ anchorId: "arti_65~2-para_1", kind: "picture" }]);
  expect(combined?.otherGaps).toEqual({
    around: [
      { anchorId: "title", kind: "title-page-only" },
      { anchorId: "title", kind: "title-page-only" },
    ],
    beside: [],
  });

  // A gap printed in one wording's body must not also remain in otherGaps
  // when another wording in the same section listed it as beside its own body.
  if (read.type !== "undetermined") {
    throw new Error("expected undetermined");
  }
  const [first, second] = read.printed;
  if (second === undefined) {
    throw new Error("expected two printed wordings");
  }
  const withSiblingOverlap = everyPrintedReading({
    ...read,
    printed: [
      {
        ...first,
        reading: {
          ...first.reading,
          otherGaps: {
            around: first.reading.otherGaps.around,
            beside: [{ anchorId: "arti_65~2-para_1", kind: "picture" }],
          },
        },
      },
      second,
    ],
  });
  expect(withSiblingOverlap?.otherGaps).toEqual(combined?.otherGaps);
});

test("gaps in governing text cut off by the slice move to otherGaps in readProvision and everyPrintedReading", () => {
  // Build enough nested governing lead-ins around a deep subdivision to exceed
  // LIMITS.legislationGoverningTextMax so readSettled slices the governing list.
  const limit = LIMITS.legislationGoverningTextMax;
  const nestedCount = limit + 2;
  const governingBlocks: Block[] = [];
  let prefix = "par_1";
  for (let index = 1; index <= nestedCount; index += 1) {
    prefix = `${prefix}-u_${String(index)}`;
    const isCut = index > limit;
    governingBlocks.push({
      id: `p-${prefix}`,
      anchorId: prefix,
      type: "paragraph",
      inlines: isCut
        ? [
            { type: "text", text: `Lead ${String(index)} ` },
            textGapInline({ kind: "table" }),
          ]
        : [{ type: "text", text: `Lead ${String(index)}:` }],
      plainText: isCut
        ? `Lead ${String(index)} ${OBJECT_SIGN}`
        : `Lead ${String(index)}:`,
    });
  }
  const leafAnchor = `${prefix}-leaf_1`;
  const statute: Statute = {
    scheme: E_SBIRKA_ANCHORS,
    blocks: [
      heading("par_1", 2, "§ 1"),
      ...governingBlocks,
      paragraph(leafAnchor, "Leaf rule."),
    ],
  };

  const reading = readProvision(statute, leafAnchor);
  expect(reading?.governingTruncated).toBe(true);
  expect(reading?.governing).toHaveLength(limit);
  expect(reading?.otherGaps).toEqual({
    around: [],
    beside: governingBlocks
      .slice(limit)
      .map(({ anchorId }) => ({ anchorId, kind: "table" })),
  });

  // In everyPrintedReading, governing text from a second wording cut off by
  // the combined slice must also move its gaps into otherGaps.
  if (reading === null) {
    throw new Error("expected reading");
  }
  const secondGoverning = {
    anchor: "par_1~2-odst_1",
    position: "lead-in" as const,
    body: {
      text: `Second lead ${OBJECT_SIGN}`,
      gaps: [
        {
          kind: "picture" as const,
          anchorId: "par_1~2-odst_1",
          at: "Second lead ".length,
        },
      ],
    },
  };
  const combined = everyPrintedReading({
    type: "undetermined",
    reason: "wording_overlap",
    printed: [
      { wording: null, reading },
      {
        wording: null,
        reading: {
          ...reading,
          otherGaps: { around: [], beside: [] },
          governing: [secondGoverning],
          governingTruncated: false,
        },
      },
    ],
  });
  expect(combined?.governingTruncated).toBe(true);
  expect(combined?.governing).toHaveLength(limit);
  expect(combined?.otherGaps.beside).toContainEqual({
    anchorId: "par_1~2-odst_1",
    kind: "picture",
  });
});

test("a statute provision preserves point letters beside spaced emphasis", () => {
  const text = "Podle lit. a i f i art. 8   p r á v a   stran.";
  const inlines = [{ type: "text", text }] as const;
  const statute = czech([
    heading("sec-1", 2, "Section 1"),
    { ...paragraph("sec-1-1", text), plainText: projectPlainText(inlines) },
  ]);
  expect(extractProvisionText(statute, "sec-1")).toBe(
    "Section 1\nPodle lit. a i f i art. 8 práva stran.",
  );
});
