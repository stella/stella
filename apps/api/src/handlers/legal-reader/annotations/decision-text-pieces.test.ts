import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import {
  createReaderTextQuoteLocator,
  type ReaderTextPiece,
  type ReaderTextQuoteSelector,
} from "@stll/legal-ast/reader-text-quote";

import { decisionAnnotationTextPieces } from "@/api/handlers/legal-reader/annotations/decision-text-pieces";

const paragraph = (anchorId: string, text: string): Block => ({
  anchorId,
  id: `id-${anchorId}`,
  inlines: [{ text, type: "text" }],
  plainText: text,
  type: "paragraph",
});

const astOf = (blocks: Block[]): DocumentAst => ({
  version: 1,
  source: { system: "test", documentId: "d-1", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: "1 C 1/2026",
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks,
});

const SUMMARY = "The tenant may withhold rent only after written notice.";
const BODY = "The court dismissed the appeal in its entirety.";

/** A mark as the reader stores it: a position and the words around it. */
const markOn = (
  piece: Pick<ReaderTextPiece, "anchorId" | "text">,
  quote: string,
): ReaderTextQuoteSelector => {
  const startOffset = piece.text.indexOf(quote);
  expect(startOffset).toBeGreaterThanOrEqual(0);
  const endOffset = startOffset + quote.length;
  return {
    blockAnchorId: piece.anchorId,
    startOffset,
    endOffset,
    quote,
    quotePrefix: piece.text.slice(Math.max(0, startOffset - 32), startOffset),
    quoteSuffix: piece.text.slice(endOffset, endOffset + 32),
  };
};

const pieceWith = (
  pieces: readonly ReaderTextPiece[],
  text: string,
): ReaderTextPiece =>
  pieces.find((piece) => piece.text.includes(text)) ??
  panic(`no piece holds ${JSON.stringify(text)}`);

const piecesOf = async (
  input: Omit<
    Parameters<typeof decisionAnnotationTextPieces>[0],
    "bodyOwner" | "readFulltext"
  > & { fulltext: string | null },
) => {
  const { fulltext, ...rest } = input;
  const read = await decisionAnnotationTextPieces({
    ...rest,
    bodyOwner: "host",
    readFulltext: async () => await Promise.resolve(fulltext),
  });
  return read.type === "pieces" ? read.pieces : panic("no readable text");
};

describe("decisionAnnotationTextPieces", () => {
  test("saved headnote marks follow the printed quote when a supplement disappears", async () => {
    const shortNote = "Written notice is required.";
    const printed = { anchorId: "late", text: shortNote };
    for (const legalSentence of [shortNote, "The order stands."]) {
      const pieces = await piecesOf({
        ast: astOf([
          paragraph("body", BODY),
          {
            type: "paragraph",
            id: "note",
            anchorId: printed.anchorId,
            role: "headnotes",
            plainText: shortNote,
            inlines: [{ type: "text", text: shortNote }],
          },
        ]),
        fulltext: null,
        metadata: { legalSentence },
      });
      const locate = createReaderTextQuoteLocator(pieces);
      const placed = { status: "placed", blockAnchorId: printed.anchorId };
      expect(locate(markOn(printed, shortNote))).toMatchObject(placed);
      const old = {
        anchorId: "supplement-legal-sentence:0",
        text: legalSentence,
      };
      expect(locate(markOn(old, legalSentence))).toMatchObject(
        legalSentence === shortNote
          ? placed
          : { status: "orphaned", reason: "quote_not_found" },
      );
    }
  });

  test("a late summary stays anchored after the ruling without plaintext", async () => {
    const pieces = await piecesOf({
      ast: astOf([
        paragraph("body", BODY),
        {
          type: "paragraph",
          id: "summary",
          anchorId: "late",
          role: "summary",
          plainText: SUMMARY,
          inlines: [{ type: "text", text: SUMMARY }],
        },
      ]),
      fulltext: null,
      metadata: null,
    });
    expect(pieces.map((piece) => piece.anchorId)).toEqual(["body", "late"]);
  });

  // The decision's blocks carry no marked-up headnote, so the reader draws
  // the publisher's summary field above the body, and a mark made there is
  // stored against that supplement's anchor.
  const withSummary = async () => {
    const pieces = await piecesOf({
      ast: astOf([paragraph("p-1", BODY)]),
      fulltext: null,
      metadata: { summary: SUMMARY },
    });
    return { locate: createReaderTextQuoteLocator(pieces), pieces };
  };

  test("places a mark made on the publisher's summary", async () => {
    const { locate, pieces } = await withSummary();
    const summary = pieceWith(pieces, SUMMARY);
    expect(summary.anchorId).toBe("supplement-summary:0");
    expect(locate(markOn(summary, "withhold rent"))).toEqual({
      status: "placed",
      blockAnchorId: "supplement-summary:0",
      startOffset: SUMMARY.indexOf("withhold rent"),
      endOffset: SUMMARY.indexOf("withhold rent") + "withhold rent".length,
    });
  });

  test("still places a mark on the body", async () => {
    const { locate, pieces } = await withSummary();
    expect(locate(markOn(pieceWith(pieces, BODY), "dismissed"))).toMatchObject({
      status: "placed",
      blockAnchorId: "p-1",
    });
  });

  test("reports a quote the reader shows nowhere as not found", async () => {
    const { locate } = await withSummary();
    expect(
      locate({
        blockAnchorId: "supplement-summary:0",
        startOffset: 0,
        endOffset: 12,
        quote: "never stated",
        quotePrefix: "",
        quoteSuffix: "",
      }),
    ).toEqual({ status: "orphaned", reason: "quote_not_found" });
  });

  test("places a mark on the plain text of a decision without an AST", async () => {
    const plain = await piecesOf({
      ast: null,
      fulltext: BODY,
      metadata: {},
    });
    expect(
      createReaderTextQuoteLocator(plain)(
        markOn(pieceWith(plain, BODY), "the appeal"),
      ),
    ).toMatchObject({ status: "placed" });
  });

  test("places a mark on plain text that joins a printed case number", async () => {
    const text = "12 C 34/2026";
    const joined = await piecesOf({
      ast: astOf([
        {
          anchorId: "p-1",
          id: "p-1",
          inlines: [{ text, type: "text" }],
          plainText: text,
          role: "case-number",
          type: "paragraph",
        },
      ]),
      fulltext: BODY,
      metadata: {},
    });
    const locateJoined = createReaderTextQuoteLocator(joined);
    for (const quote of [text, "the appeal"]) {
      expect(
        locateJoined(markOn(pieceWith(joined, quote), quote)),
      ).toMatchObject({ status: "placed" });
    }
  });

  test("a decision with neither text is unreadable, not empty", async () => {
    expect(
      await decisionAnnotationTextPieces({
        ast: null,
        bodyOwner: "host",
        metadata: { summary: SUMMARY },
        readFulltext: async () => await Promise.resolve(null),
      }),
    ).toEqual({ type: "unreadable" });
  });

  const numberLine: Block = {
    anchorId: "p-1",
    id: "p-1",
    inlines: [{ text: "12 C 34/2026", type: "text" }],
    plainText: "12 C 34/2026",
    role: "case-number",
    type: "paragraph",
  };

  test("a case number without its judgment is unreadable, so no mark is orphaned", async () => {
    expect(
      await decisionAnnotationTextPieces({
        ast: astOf([numberLine]),
        bodyOwner: "host",
        metadata: {},
        readFulltext: async () => await Promise.resolve(null),
      }),
    ).toEqual({ type: "unreadable" });
  });

  test("a judgment the reader takes from a collection is unreadable here", async () => {
    expect(
      await decisionAnnotationTextPieces({
        ast: astOf([paragraph("p-1", BODY)]),
        bodyOwner: "collection",
        metadata: {},
        readFulltext: async () => await Promise.resolve(BODY),
      }),
    ).toEqual({ type: "unreadable" });
  });
});
