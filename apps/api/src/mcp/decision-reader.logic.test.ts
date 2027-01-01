import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  type DocumentAst,
  type ParagraphBlock,
  persistedDocumentAstSchema,
} from "@stll/legal-ast/document-ast";

import { locateDecisionBlocks } from "./case-law-decision-outline";
import {
  openDecisionArgs,
  READER_PAGE_CONTENT_CHARS,
} from "./decision-reader-contract";
import {
  decodeReaderCursor,
  encodeReaderCursor,
  packReaderPage,
  readerVersion,
  selectReaderWindow,
} from "./decision-reader.logic";
import { toPlainCorpusText } from "./tool-utils";

const astOf = (blocks: ParagraphBlock[]) =>
  ({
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
    blocks,
  }) satisfies DocumentAst;
const paragraph = (number: number, text = `Court paragraph ${number}`) =>
  ({
    id: `block-${number}`,
    anchorId: `publisher-${number}`,
    type: "paragraph",
    number,
    inlines: [{ type: "text", text }],
    plainText: text,
  }) satisfies ParagraphBlock;

describe("decision reader paragraph windows", () => {
  test("court numbers resolve to publisher anchors, never block ordinals", () => {
    const blocks = [paragraph(48), paragraph(49), paragraph(50)];
    expect(
      selectReaderWindow({
        ast: astOf(blocks),
        paragraphs: { from: 48, to: 50 },
      }),
    ).toEqual({
      status: "selected",
      truncated: false,
      window: blocks.map((block) => ({
        number: block.number,
        anchorId: block.anchorId,
        text: block.plainText,
      })),
    });
    expect(
      selectReaderWindow({
        ast: astOf(blocks),
        paragraphs: { from: 1, to: 1 },
      }),
    ).toEqual({ status: "not_found", missing: [1] });
    expect(
      selectReaderWindow({
        ast: astOf([paragraph(48), paragraph(50)]),
        paragraphs: { from: 48, to: 50 },
      }),
    ).toEqual({ status: "not_found", missing: [49] });
    expect(
      selectReaderWindow({
        ast: astOf([paragraph(48), paragraph(48)]),
        paragraphs: { from: 48, to: 49 },
      }),
    ).toEqual({ status: "not_found", missing: [49] });
  });
  test("explicit windows refuse oversize selections and default windows mark truncation", () => {
    expect(
      selectReaderWindow({
        ast: astOf([paragraph(48, "a".repeat(8001))]),
        paragraphs: { from: 48, to: 48 },
      }),
    ).toEqual({ status: "too_large" });
    const selected = selectReaderWindow({
      ast: astOf([paragraph(48, "a".repeat(8001))]),
      paragraphs: undefined,
    });
    expect(selected.status).toBe("selected");
    if (selected.status === "selected") {
      expect(selected.truncated).toBe(true);
      expect(selected.window.at(0)?.text.length).toBe(8000);
    }
  });
  test("the advertised schema parses the same court range input", () => {
    const id = "af6c7d89-41ab-42ba-814e-b657703584eb";
    expect(
      v.safeParse(openDecisionArgs, { decision_id: id, paragraphs: "48-53" })
        .success,
    ).toBe(true);
    expect(
      v.safeParse(openDecisionArgs, { decision_id: id, paragraphs: "48–53" })
        .success,
    ).toBe(true);
    expect(
      v.safeParse(openDecisionArgs, { decision_id: id, paragraphs: null })
        .success,
    ).toBe(true);
  });
  test("the default window marks the whole blocks it leaves out as truncated", () => {
    const short = [paragraph(1), paragraph(2), paragraph(3)];
    const exact = selectReaderWindow({
      ast: astOf(short),
      paragraphs: undefined,
    });
    expect(exact).toMatchObject({ status: "selected", truncated: false });
    const omitted = selectReaderWindow({
      ast: astOf([...short, paragraph(4)]),
      paragraphs: undefined,
    });
    if (omitted.status !== "selected") {
      throw new Error("Expected a default window");
    }
    expect(omitted.window.map((item) => item.number)).toEqual([1, 2, 3]);
    expect(omitted.truncated).toBe(true);
  });
  test("default window bounds preserve Unicode code points without exceeding the budget", () => {
    const selected = selectReaderWindow({
      ast: astOf([paragraph(48, `${"a".repeat(7999)}😀`)]),
      paragraphs: undefined,
    });
    if (selected.status !== "selected") {
      throw new Error("Expected a bounded default window");
    }
    expect(selected.truncated).toBe(true);
    expect(selected.window.at(0)?.text).toBe("a".repeat(7999));
  });
});
describe("decision reader bounded pages", () => {
  test("pagination round-trips the whole decision exactly once with JSON escaping counted", () => {
    const blocks = Array.from({ length: 160 }, (_, index) =>
      paragraph(index + 1, `${index} ${'"\\\n😀'.repeat(600)}`),
    );
    expect(JSON.stringify(blocks).length).toBeGreaterThan(
      READER_PAGE_CONTENT_CHARS,
    );
    let offset = 0;
    const read: ParagraphBlock[] = [];
    const offsets = new Set<number>();
    for (;;) {
      expect(offsets.has(offset)).toBe(false);
      offsets.add(offset);
      const page = packReaderPage(blocks, offset);
      expect(page.status).toBe("packed");
      if (page.status !== "packed") {
        throw new Error("Expected a packed reader page");
      }
      expect(JSON.stringify(page.items).length).toBeLessThanOrEqual(
        READER_PAGE_CONTENT_CHARS,
      );
      read.push(...page.items);
      if (page.nextOffset === null) {
        break;
      }
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }
    expect(read).toEqual(blocks);
    expect(new Set(read.map((block) => block.id)).size).toBe(blocks.length);
  });
  test("an oversized indivisible block is refused and cannot create a repeating page", () => {
    expect(
      packReaderPage([paragraph(1, "x".repeat(READER_PAGE_CONTENT_CHARS))], 0),
    ).toEqual({
      status: "too_large",
    });
    expect(packReaderPage([paragraph(1)], 2)).toEqual({
      status: "invalid_offset",
    });
    expect(packReaderPage([], 0)).toEqual({
      status: "packed",
      items: [],
      nextOffset: null,
    });
  });
  test("cursor encoding is deterministic and round-trips every phase", () => {
    for (const phase of ["blocks", "citations", "provisions"] as const) {
      const cursor = {
        decisionId: "decision",
        version: readerVersion({ primary: [paragraph(48)], editions: [] }),
        phase,
        offset: 12,
        blockOffset: 0,
        referenceCursor: "reference",
        batchDigest: phase === "blocks" ? null : "digest",
      };
      expect(encodeReaderCursor(cursor)).toBe(encodeReaderCursor(cursor));
      expect(decodeReaderCursor(encodeReaderCursor(cursor))).toEqual(cursor);
    }
    for (const cursor of [
      "",
      "invalid",
      Buffer.from('[{"phase":"blocks","offset":-1}]').toBase64({
        alphabet: "base64url",
        omitPadding: true,
      }),
    ]) {
      expect(decodeReaderCursor(cursor)).toBeNull();
    }
    expect(readerVersion({ primary: [paragraph(48)], editions: [] })).not.toBe(
      readerVersion({ primary: [paragraph(48, "Changed")], editions: [] }),
    );
  });
});

test("decision windows and quote positions preserve stored scripts and table separators", () => {
  const ast = v.parse(persistedDocumentAstSchema, {
    version: 1,
    blocks: [
      {
        ...paragraph(1, "Art. 5059"),
        inlines: [
          { type: "text", text: "Art. 505" },
          { type: "superscript", children: [{ type: "text", text: "9" }] },
        ],
      },
      {
        type: "table",
        id: "table",
        anchorId: "t1",
        plainText: "A | B",
        rows: [
          ["A", "B"].map((text) => ({
            plainText: text,
            inlines: [{ type: "text", text }],
          })),
        ],
      },
      {
        ...paragraph(2, "10−2"),
        inlines: [
          { type: "text", text: "10" },
          { type: "superscript", children: [{ type: "text", text: "−2" }] },
        ],
      },
    ],
  });
  const expected = "¶ 1 Art. 5059\n\nA | B\n\n¶ 2 10−2";
  const text = toPlainCorpusText({ blocks: ast.blocks, fulltext: null });
  expect({
    text,
    reader: selectReaderWindow({ ast, paragraphs: undefined }),
    positions: locateDecisionBlocks(ast.blocks, text ?? ""),
    publisher: toPlainCorpusText({ blocks: ast.blocks, fulltext: expected }),
  }).toMatchObject({
    text: expected,
    reader: {
      window: [{ text: "Art. 5059" }, { text: "A | B" }, { text: "10−2" }],
    },
    positions: [
      { start: 4, end: 13 },
      { start: 15, end: 20 },
      { start: 26, end: 30 },
    ],
    publisher: expected,
  });
});

test("a fresh decision projection normalizes a typed signed power", () => {
  const ast = v.parse(persistedDocumentAstSchema, {
    version: 1,
    blocks: [
      {
        type: "paragraph",
        id: "p1",
        anchorId: "p-1",
        inlines: [{ type: "text", text: "10⁻⁷" }],
      },
    ],
  });
  expect(selectReaderWindow({ ast, paragraphs: undefined })).toMatchObject({
    window: [{ text: "10^-7" }],
  });
});
