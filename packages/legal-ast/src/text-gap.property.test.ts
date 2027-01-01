/**
 * A gap changes what a statute's text says about itself, never the words.
 *
 * The same document is built with and without its gaps, so every property
 * compares two documents a writer could store rather than a text with an
 * expectation written beside it.
 */

import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import {
  blockSchema,
  isDocumentAst,
  parseDocumentAst,
  persistedAstDegradations,
  plainTextOf,
  withProjectedPlainText,
} from "./document-ast.js";
import type { Block, DocumentAst } from "./document-ast.js";
import {
  hasInlineChildren,
  IMAGE_PLACEHOLDER,
  isInline,
  OBJECT_SIGN,
  TEXT_GAP_KINDS,
} from "./inline.js";
import type { Inline, TextGap } from "./inline.js";
import {
  blockGaps,
  holdsTextGap,
  inlinesOfTextWithGaps,
  joinTextsWithGaps,
  placeGaps,
  storedBlockText,
  textGapInline,
  textWithGapMarkers,
  trimTextWithGaps,
} from "./text-gap.js";
import { normalizeWordHyphensInDecision } from "./word-hyphens.js";

const gapArb: fc.Arbitrary<TextGap> = fc
  .record(
    {
      kind: fc.constantFrom(...TEXT_GAP_KINDS),
      file: fc.constant("https://files.test/annex.pdf"),
      page: fc.integer({ min: 1, max: 900 }),
    },
    { requiredKeys: ["kind"] },
  )
  .map((gap) => gap);

/** Words as a source prints them; a source may print the sign itself. */
const wordsArb = fc
  .array(
    fc.constantFrom(
      "a",
      "§ 5",
      "č",
      "1",
      " ",
      "\n",
      "\t",
      "R O Z",
      OBJECT_SIGN,
    ),
    { minLength: 1, maxLength: 4 },
  )
  .map((parts) => parts.join(""));

const { inline: inlineArb } = fc.letrec<{ inline: Inline }>((tie) => ({
  inline: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    wordsArb.map((text): Inline => ({ type: "text", text })),
    gapArb.map((gap): Inline => textGapInline(gap)),
    fc.constant<Inline>({ type: "line-break" }),
    fc.constant<Inline>({ type: "text", kind: "image", text: OBJECT_SIGN }),
    fc
      .tuple(
        fc.constantFrom("bold", "italic", "superscript"),
        fc.array(tie("inline"), { maxLength: 3 }),
      )
      .map(([type, children]): Inline => ({ type, children })),
    fc
      .array(tie("inline"), { maxLength: 3 })
      .map((children): Inline => ({ type: "link", href: "#par_1", children })),
  ),
}));

const runArb = fc.array(inlineArb, { maxLength: 5 });

/** One block of each kind that carries words, its text not yet projected. */
const blockArb = fc.oneof(
  runArb.map((inlines) => (id: string): Block => ({
    id,
    anchorId: id,
    type: "paragraph",
    inlines,
    plainText: "",
  })),
  runArb.map((inlines) => (id: string): Block => ({
    id,
    anchorId: id,
    type: "heading",
    level: 3,
    inlines,
    plainText: "",
  })),
  fc
    .array(fc.array(runArb, { minLength: 1, maxLength: 3 }), {
      minLength: 1,
      maxLength: 2,
    })
    .map((rows) => (id: string): Block => ({
      id,
      anchorId: id,
      type: "table",
      rows: rows.map((row) =>
        row.map((inlines) => ({ inlines, plainText: "" })),
      ),
      plainText: "",
    })),
);

const documentArb = fc
  .array(blockArb, { minLength: 1, maxLength: 5 })
  .map((builds): DocumentAst =>
    withProjectedPlainText({
      version: 1,
      source: { system: "", documentId: "", webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: builds.map((build, index) => build(`b${String(index)}`)),
    }),
  );

const withoutGaps = (inlines: readonly Inline[]): Inline[] =>
  inlines.flatMap((inline): Inline[] => {
    if (inline.type === "gap") {
      return [];
    }
    return hasInlineChildren(inline)
      ? [{ ...inline, children: withoutGaps(inline.children) }]
      : [inline];
  });

const runsOf = (block: Block): readonly (readonly Inline[])[] => {
  switch (block.type) {
    case "heading":
    case "paragraph":
      return [block.inlines];
    case "table":
      return block.rows.flatMap((row) => row.map(({ inlines }) => inlines));
    case "image":
      return [];
    default:
      block satisfies never;
      return panic("Unhandled block type");
  }
};

/** Counted by a walk of its own, not by the function under test. */
const countGaps = (inlines: readonly Inline[]): number => {
  let count = 0;
  for (const inline of inlines) {
    if (inline.type === "gap") {
      count += 1;
    } else if (hasInlineChildren(inline)) {
      count += countGaps(inline.children);
    }
  }
  return count;
};

const MARKER = "[[gap]]";
const occurrences = (text: string, part: string): number =>
  text.split(part).length - 1;

const servedDocument = ({ blocks }: DocumentAst) =>
  joinTextsWithGaps(
    blocks.map((block) => trimTextWithGaps(storedBlockText(block))),
    "\n",
  );

describe("gaps in a document's text", () => {
  test("without its signs a text is the text of the document without gaps", async () => {
    await assertProperty(
      "without its signs a text is the text of the document without gaps",
      fc.property(documentArb, ({ blocks }) => {
        for (const run of blocks.flatMap(runsOf)) {
          const marked = textWithGapMarkers(
            storedBlockText({
              id: "p",
              anchorId: "p",
              type: "paragraph",
              inlines: [...run],
              plainText: plainTextOf(run),
            }),
            () => "",
          );
          expect(marked).toBe(plainTextOf(withoutGaps(run)));
        }
      }),
    );
  });

  test("a served document carries one marker for each gap", async () => {
    await assertProperty(
      "a served document carries one marker for each gap",
      fc.property(documentArb, (ast) => {
        const gaps = ast.blocks
          .flatMap(runsOf)
          .flatMap((run) => Array.from({ length: countGaps(run) })).length;
        const part = servedDocument(ast);
        const served = textWithGapMarkers(part, () => MARKER);
        expect(part.gaps).toHaveLength(gaps);
        expect(occurrences(served, MARKER)).toBe(gaps);
        // The markers are all that serving changes.
        expect(textWithGapMarkers(part, () => OBJECT_SIGN)).toBe(part.text);
        expect(holdsTextGap(ast)).toBe(gaps > 0);
      }),
    );
  });

  test("each gap keeps what is known about it and its block, in reading order", async () => {
    await assertProperty(
      "each gap keeps what is known about it and its block, in reading order",
      fc.property(documentArb, (ast) => {
        const known = ast.blocks.flatMap((block) =>
          blockGaps(block).map((gap) => ({ ...gap, anchorId: block.anchorId })),
        );
        const part = servedDocument(ast);
        expect(part.gaps.map(({ at: _at, ...gap }) => gap)).toEqual(known);
        for (const { at } of part.gaps) {
          expect(part.text.charAt(at)).toBe(OBJECT_SIGN);
        }
      }),
    );
  });

  test("a text sent without its structure draws the same gaps", async () => {
    await assertProperty(
      "a text sent without its structure draws the same gaps",
      fc.property(documentArb, ({ blocks }) => {
        for (const block of blocks) {
          const sent = storedBlockText(block);
          const drawn = inlinesOfTextWithGaps(sent);
          expect(drawn.every(isInline)).toBe(true);
          expect(plainTextOf(drawn)).toBe(sent.text);
          expect(countGaps(drawn)).toBe(sent.gaps.length);
        }
      }),
    );
  });

  test("storage keeps every gap, and the hyphen reader takes a text without one", async () => {
    await assertProperty(
      "storage keeps every gap, and the hyphen reader takes a text without one",
      fc.property(documentArb, (ast) => {
        const written = JSON.stringify(ast);
        const stored: unknown = JSON.parse(written);
        expect(parseDocumentAst(stored)?.blocks).toEqual(ast.blocks);
        expect(persistedAstDegradations(stored)).toEqual([]);
        // It reads decisions, which mark no missing words.
        const read = () => normalizeWordHyphensInDecision({ documentAst: ast });
        if (holdsTextGap(ast)) {
          expect(read).toThrow("Unhandled inline kind");
        } else {
          expect(read().documentAst).toBe(ast);
        }
      }),
    );
  });

  test("only a stored document holds a gap, no other block contract", async () => {
    await assertProperty(
      "only a stored document holds a gap, no other block contract",
      fc.property(documentArb, (ast) => {
        expect(isDocumentAst(ast)).toBe(true);
        for (const block of ast.blocks) {
          expect(v.is(blockSchema, block)).toBe(blockGaps(block).length === 0);
        }
      }),
    );
  });
});

describe("a gap a reader does not know", () => {
  const stored = (gap: unknown) => ({
    version: 1,
    blocks: [{ id: "p1", anchorId: "p1", type: "paragraph", inlines: [gap] }],
  });
  const sign = [{ type: "text", text: OBJECT_SIGN }];

  test("reads as a gap of the least specific kind and is reported", () => {
    const raw = stored({ type: "gap", kind: "watermark", children: sign });
    expect(parseDocumentAst(raw)?.blocks.flatMap(blockGaps)).toEqual([
      { kind: "other" },
    ]);
    expect(persistedAstDegradations(raw)).toEqual([
      { kind: "inline-type", blockId: "p1", type: "gap-watermark" },
    ]);
  });

  test("cannot be written: a kind, a sign or an address out of the contract", () => {
    const gap = { type: "gap", kind: "table", children: sign };
    expect(isInline(gap)).toBe(true);
    for (const defect of [
      { ...gap, kind: "watermark" },
      { ...gap, children: [] },
      { ...gap, children: [{ type: "text", text: "A table is missing." }] },
      { ...gap, children: [...sign, ...sign] },
      { ...gap, file: "http://files.test/annex.pdf" },
      { ...gap, file: "data:text/html,annex" },
      { ...gap, page: 0 },
    ]) {
      expect(isInline(defect)).toBe(false);
    }
  });

  test("whose sign the stored text does not hold is placed at its end", () => {
    const block: Block = {
      id: "p1",
      anchorId: "p1",
      type: "paragraph",
      inlines: [
        { type: "text", text: "Fees are " },
        textGapInline({ kind: "table" }),
      ],
      plainText: "Fees are",
    };
    expect(textWithGapMarkers(storedBlockText(block), () => MARKER)).toBe(
      `Fees are${MARKER}`,
    );
  });

  test("unpaired signs leave no bare sign, never double-mark, and never guess a typed kind", () => {
    const block: Block = {
      id: "p1",
      anchorId: "p1",
      type: "paragraph",
      inlines: [
        { type: "text", text: "Fees are " },
        textGapInline({ kind: "table" }),
        { type: "text", text: " and " },
        textGapInline({ kind: "picture" }),
      ],
      plainText: `Fees are ${OBJECT_SIGN} and more`,
    };
    const placed = storedBlockText(block);
    const marked = textWithGapMarkers(placed, ({ kind }) => `[${kind}]`);
    expect(marked).not.toContain(OBJECT_SIGN);
    expect(marked).toBe("Fees are [other] and more[other]");
    expect(placed.gaps).toEqual([
      { kind: "other", anchorId: null, at: 9 },
      { kind: "other", anchorId: null, at: placed.text.length },
    ]);
    const drawn = inlinesOfTextWithGaps(placed);
    expect(
      drawn.some(
        (inline) => inline.type === "text" && inline.text.includes(OBJECT_SIGN),
      ),
    ).toBe(false);

    // Zero signs with several known gaps adds at most one mark at the end.
    const noSigns = placeGaps("Fees are missing", [block]);
    expect(noSigns.gaps).toEqual([
      { kind: "other", anchorId: null, at: "Fees are missing".length },
    ]);

    // More signs than known gaps marks only the signs, with nothing added at the end.
    const extraSigns = placeGaps(
      `${OBJECT_SIGN} a ${OBJECT_SIGN} b ${OBJECT_SIGN}`,
      [block],
    );
    expect(extraSigns.gaps).toEqual([
      { kind: "other", anchorId: null, at: 0 },
      { kind: "other", anchorId: null, at: 4 },
      { kind: "other", anchorId: null, at: 8 },
    ]);
  });

  test("placeGaps returns no gaps whenever blocks hold no known gap node", () => {
    const plain: Block = {
      id: "p1",
      anchorId: "p1",
      type: "paragraph",
      inlines: [{ type: "text", text: "Article 1." }],
      plainText: "Article 1.",
    };
    const withImage: Block = {
      id: "p2",
      anchorId: "p2",
      type: "paragraph",
      inlines: [
        { type: "text", text: "See " },
        IMAGE_PLACEHOLDER,
        { type: "text", text: " and " },
        IMAGE_PLACEHOLDER,
      ],
      plainText: `See ${OBJECT_SIGN} and ${OBJECT_SIGN}`,
    };
    const withLiteralSign: Block = {
      id: "p3",
      anchorId: "p3",
      type: "paragraph",
      inlines: [{ type: "text", text: `See ${OBJECT_SIGN} below.` }],
      plainText: `See ${OBJECT_SIGN} below.`,
    };
    for (const [text, blocks] of [
      ["Article 1.", [plain]],
      [`See ${OBJECT_SIGN} and ${OBJECT_SIGN}`, [withImage]],
      [`See ${OBJECT_SIGN} below.`, [withLiteralSign]],
      [`Article 1. ${OBJECT_SIGN}`, [plain]],
      [`See ${OBJECT_SIGN}`, [withImage]],
      [`See ${OBJECT_SIGN} below.`, []],
    ] as const) {
      expect(placeGaps(text, blocks)).toEqual({ text, gaps: [] });
    }
  });
});
