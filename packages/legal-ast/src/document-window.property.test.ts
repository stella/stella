/**
 * A head window is bounded by construction: whatever the document, the head
 * and outline a read carries serialize to no more than the budget, and a
 * document that fits is never changed. Generated, because the documents that
 * break a bound are the long and lumpy ones nobody writes by hand (one table
 * larger than the budget, a run of multi-byte text).
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty, propertySeed } from "@stll/property-testing";

import type {
  Block,
  DocumentAst,
  HeadingLevel,
  TableCell,
} from "./document-ast.js";
import type { DocumentWindowBudget } from "./document-window-budget.js";
import {
  DOCUMENT_WINDOW_KIND,
  documentHeadParts,
  documentWindowSchema,
  serializedBytes,
  serializedTextBytes,
  windowDocumentText,
} from "./document-window.js";

/**
 * Text with one-, two-, three- and four-byte code points, and characters
 * JSON escapes or might be thought to (line breaks, a quote, a backslash,
 * control characters, a line separator, a lone surrogate).
 */
const text = (maxLength: number) =>
  fc
    .array(
      fc.constantFrom(
        "a",
        " ",
        "§",
        "č",
        "ř",
        "€",
        "😀",
        "\n",
        '"',
        "\\",
        "\u0001",
        "\t",
        "\u007F",
        String.fromCodePoint(0x20_28),
        // A lone surrogate, which JSON writes as an escape.
        "\uD800",
      ),
      {
        maxLength,
      },
    )
    .map((parts) => parts.join(""));

const inline = (maxLength: number) =>
  text(maxLength).map((value) => [{ type: "text" as const, text: value }]);

const heading = (id: string): fc.Arbitrary<Block> =>
  fc
    .tuple(
      fc.constantFrom<HeadingLevel>(1, 2, 3),
      fc.integer({ min: 1, max: 999 }),
      text(40),
    )
    .map(([level, number, title]) => ({
      id,
      anchorId: `a-${id}`,
      type: "heading",
      level,
      inlines: [{ type: "text", text: `§ ${number} ${title}` }],
      plainText: `§ ${number} ${title}`,
    }));

const paragraph = (id: string, maxLength: number): fc.Arbitrary<Block> =>
  inline(maxLength).map((inlines) => ({
    id,
    anchorId: `a-${id}`,
    type: "paragraph",
    inlines,
    plainText: inlines[0]?.text ?? "",
  }));

const table = (id: string): fc.Arbitrary<Block> =>
  fc
    .array(
      fc.array(
        text(60).map((value): TableCell => ({
          inlines: [{ type: "text", text: value }],
          plainText: value,
        })),
        { minLength: 1, maxLength: 6 },
      ),
      { minLength: 1, maxLength: 40 },
    )
    .map((rows) => ({
      id,
      anchorId: `a-${id}`,
      type: "table",
      rows,
      plainText: rows
        .flat()
        .map((cell) => cell.plainText)
        .join(" "),
    }));

/** Each kind of block a generated document holds. */
const BLOCK_OF = {
  heading,
  table,
  long: (id: string) => paragraph(id, 4000),
  paragraph: (id: string) => paragraph(id, 200),
} satisfies Record<string, (id: string) => fc.Arbitrary<Block>>;

const blockKinds = fc.array(
  fc.constantFrom("heading", "paragraph", "table", "long"),
  {
    maxLength: 60,
  },
);

/** A document of headings, prose and tables, some far over any budget. */
const documentAst: fc.Arbitrary<DocumentAst> = blockKinds.chain((kinds) =>
  fc
    .tuple(...kinds.map((kind, index) => BLOCK_OF[kind](`b${index}`)))
    .map((blocks) => ({
      version: 1 as const,
      source: { system: "x", documentId: "d", webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks,
    })),
);

const budget: fc.Arbitrary<DocumentWindowBudget> = fc.record({
  headBytes: fc.integer({ min: 0, max: 20_000 }),
  outlineBytes: fc.integer({ min: 0, max: 4000 }),
});

const blocksBytes = (blocks: readonly unknown[]) =>
  blocks.reduce<number>((sum, block) => sum + serializedBytes(block), 0);

const envelopeBytes = (ast: DocumentAst) =>
  serializedBytes({ ...ast, blocks: [] });

/** The window a read of the document alone (no plain text) carries. */
const windowAst = (ast: DocumentAst, limits: DocumentWindowBudget) => {
  const read = windowDocumentText({ documentAst: ast, fulltext: null }, limits);
  return { read, ast: read.documentAst ?? ast, window: read.documentWindow };
};

describe("windowDocumentAst", () => {
  test("a partial window leaves other editions and their headings for the whole read", () => {
    const blocks = [
      { type: "paragraph", id: "a" },
      { type: "paragraph", id: "b" },
      { type: "heading", id: "c" },
    ];
    const source = {
      blocks: blocks.slice(0, 1),
      furtherEditions: [{ sourceRowId: "9", blocks: blocks.slice(1) }],
    };
    const read = windowDocumentText(
      { documentAst: source, fulltext: null },
      { headBytes: blocksBytes(blocks.slice(0, 2)), outlineBytes: 200 },
    );
    expect(read.documentAst?.blocks).toEqual(blocks.slice(0, 1));
    expect(read.documentAst).not.toHaveProperty("furtherEditions");
    expect(read.documentWindow).toMatchObject({
      headBlockCount: 1,
      blockCount: 3,
    });
  });
  test("a head and its later headings never serialize past the budget", async () => {
    await assertProperty(
      "a head and its later headings never serialize past the budget",
      fc.property(documentAst, budget, (ast, limits) => {
        const { ast: windowed, window } = windowAst(ast, limits);
        expect(v.is(documentWindowSchema, window)).toBe(true);
        if (window.kind === DOCUMENT_WINDOW_KIND.whole) {
          expect(windowed).toBe(ast);
          expect(blocksBytes(ast.blocks)).toBeLessThanOrEqual(limits.headBytes);
          return;
        }
        const { head, laterHeadings } = documentHeadParts(
          windowed.blocks,
          window,
        );
        expect(blocksBytes(head)).toBeLessThanOrEqual(limits.headBytes);
        expect(blocksBytes(laterHeadings)).toBeLessThanOrEqual(
          limits.outlineBytes,
        );
        // The whole serialized document: the blocks within the two budgets,
        // plus the document's own envelope and one separator per block.
        expect(serializedBytes(windowed)).toBeLessThanOrEqual(
          limits.headBytes +
            limits.outlineBytes +
            envelopeBytes(ast) +
            windowed.blocks.length,
        );
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  test("a head is the document's opening, and the later headings follow it in order", async () => {
    await assertProperty(
      "a head is the document's opening, and the later headings follow it in order",
      fc.property(documentAst, budget, (ast, limits) => {
        const { ast: windowed, window } = windowAst(ast, limits);
        const { head, laterHeadings } = documentHeadParts(
          windowed.blocks,
          window,
        );
        expect(ast.blocks.slice(0, head.length)).toEqual(head);
        if (window.kind === DOCUMENT_WINDOW_KIND.whole) {
          expect(head).toEqual(ast.blocks);
          return;
        }
        expect(window.blockCount).toBe(ast.blocks.length);
        // Every block after the head is a heading: nothing else is carried.
        expect(laterHeadings.length).toBe(
          windowed.blocks.length - window.headBlockCount,
        );
        // The cut is at the first block that did not fit.
        const next = ast.blocks[head.length];
        expect(next).toBeDefined();
        expect(blocksBytes(head) + serializedBytes(next)).toBeGreaterThan(
          limits.headBytes,
        );
        const later = ast.blocks
          .slice(head.length)
          .filter((block) => block.type === "heading");
        expect(later.slice(0, laterHeadings.length)).toEqual(laterHeadings);
        expect(window.outlineComplete).toBe(
          laterHeadings.length === later.length,
        );
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });
});

describe("windowDocumentText", () => {
  test("blocks and text together stay within the head budget", async () => {
    await assertProperty(
      "blocks and text together stay within the head budget",
      fc.property(
        fc.option(documentAst, { nil: null }),
        fc.option(text(30_000), { nil: null }),
        budget,
        (ast, fulltext, limits) => {
          const read = windowDocumentText(
            { documentAst: ast, fulltext },
            limits,
          );
          if (read.documentWindow.kind === DOCUMENT_WINDOW_KIND.whole) {
            expect(read.documentAst).toBe(ast);
            expect(read.fulltext).toBe(fulltext);
            return;
          }
          const { head: headBlocks } = documentHeadParts(
            read.documentAst?.blocks ?? [],
            read.documentWindow,
          );
          const textBytes =
            read.fulltext === null ? 0 : serializedTextBytes(read.fulltext);
          expect(blocksBytes(headBlocks) + textBytes).toBeLessThanOrEqual(
            limits.headBytes,
          );
          if (fulltext !== null && read.fulltext !== null) {
            expect(fulltext.startsWith(read.fulltext)).toBe(true);
            expect(read.documentWindow.fulltextLength).toBe(fulltext.length);
          }
        },
      ),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  test("a text without line breaks keeps every code point that fits", async () => {
    await assertProperty(
      "a text without line breaks keeps every code point that fits",
      fc.property(
        text(30_000).map((value) => value.replaceAll("\n", " ")),
        fc.integer({ min: 0, max: 20_000 }),
        (fulltext, headBytes) => {
          const read = windowDocumentText(
            { documentAst: null, fulltext },
            { headBytes, outlineBytes: 0 },
          );
          if (read.documentWindow.kind === DOCUMENT_WINDOW_KIND.whole) {
            expect(serializedTextBytes(fulltext)).toBeLessThanOrEqual(
              headBytes,
            );
            return;
          }
          const cut = read.fulltext ?? "";
          const next = String.fromCodePoint(
            fulltext.codePointAt(cut.length) ?? 0,
          );
          expect(serializedTextBytes(cut)).toBeLessThanOrEqual(headBytes);
          expect(serializedTextBytes(cut + next)).toBeGreaterThan(headBytes);
        },
      ),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  test("escapes cost what they serialize to, in one pass", () => {
    const cut = (fulltext: string, headBytes: number) =>
      windowDocumentText(
        { documentAst: null, fulltext },
        { headBytes, outlineBytes: 0 },
      ).fulltext;
    expect(cut("\u0001\u0001", 10)).toBe("\u0001");
    expect(cut(`${"a".repeat(20)}${"\u0001".repeat(20)}`, 40)).toBe(
      `${"a".repeat(20)}${"\u0001".repeat(3)}`,
    );
    const quotes = `${'"'.repeat(114_688)}a`;
    expect(cut(quotes, 229_376)).toBe('"'.repeat(114_688));
  });
});
