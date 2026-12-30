import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Block } from "@stll/legal-ast/document-ast";
import {
  readerTextQuoteContext,
  readerTextQuoteKey,
} from "@stll/legal-ast/reader-text-quote";
import { assertProperty } from "@stll/property-testing";

import { placeInheritedLibraryMarks } from "./annotation-continuity";

const paragraph = (index: number, plainText: string): Block => ({
  type: "paragraph",
  id: `b-${String(index)}`,
  anchorId: `b-${String(index)}`,
  plainText,
  inlines: [{ type: "text", text: plainText }],
});

const word = fc.constantFrom("sp. zn.", "12/", "34", "§", "nájem", "é", "📄");
const space = fc.constantFrom("", " ", "\u{a0}", "  ");
/** Words of a section, each with the space after it before and after. */
const paragraphs = fc.array(
  fc.array(fc.tuple(word, space, space), { minLength: 1, maxLength: 8 }),
  { minLength: 1, maxLength: 4 },
);
const span = fc.record({
  paragraph: fc.nat(),
  from: fc.nat(),
  words: fc.integer({ min: 1, max: 4 }),
  group: fc.constantFrom(null, "g-1", "g-2"),
  origin: fc.constantFrom(
    "same_reading" as const,
    "earlier_reading" as const,
    "removed_section" as const,
  ),
  /** Words no reading of the section holds. */
  isForeign: fc.boolean(),
});

describe("placeInheritedLibraryMarks", () => {
  test("library marks are all placed on their words or listed as unplaced", async () => {
    await assertProperty(
      "library marks are all placed on their words or listed as unplaced",
      fc.property(
        paragraphs,
        fc.array(span, { maxLength: 8 }),
        (content, spans) => {
          const marks = spans.map((chosen, index) => {
            const at = chosen.paragraph % content.length;
            const words = content.at(at) ?? [];
            const first = chosen.from % words.length;
            const start = words
              .slice(0, first)
              .map(([text, before]) => text + before)
              .join("").length;
            const text = words.map(([part, before]) => part + before).join("");
            const quote = words
              .slice(first, first + chosen.words)
              .map(([part, before]) => part + before)
              .join("")
              .trimEnd();
            const position = {
              startOffset: start,
              endOffset: start + quote.length,
            };
            return {
              id: `m-${String(index)}`,
              groupId: chosen.group,
              origin: chosen.origin,
              blockAnchorId: `b-${String(at)}`,
              ...position,
              ...readerTextQuoteContext(text, position),
              quote: chosen.isForeign ? `cizí ${quote}` : quote,
            };
          });
          const blocks = content.map((words, index) =>
            paragraph(
              index,
              words.map(([text, , after]) => text + after).join(""),
            ),
          );
          const listed = placeInheritedLibraryMarks(marks, blocks);
          expect(listed.map(({ id }) => id)).toEqual(marks.map(({ id }) => id));
          for (const [index, mark] of listed.entries()) {
            const isForeign = spans.at(index)?.isForeign;
            if (mark.origin === "same_reading") {
              const { placement, ...stored } = mark;
              expect(placement).toEqual({ status: "placed" });
              expect([stored]).toEqual(marks.slice(index, index + 1));
              continue;
            }
            if (mark.origin === "removed_section") {
              expect(mark.placement).toEqual({
                status: "unplaced",
                reason: "section_removed",
              });
              continue;
            }
            if (mark.placement.status === "unplaced") {
              // Long passages tolerate changed word boundaries.
              if (
                !isForeign &&
                mark.groupId === null &&
                readerTextQuoteKey(
                  mark.quote + mark.quotePrefix + mark.quoteSuffix,
                ).length >= 32
              ) {
                expect(mark.placement.reason).toBe("quote_ambiguous");
              }
              continue;
            }
            expect(isForeign).toBe(false);
            const text = blocks.find(
              (block) => block.anchorId === mark.blockAnchorId,
            )?.plainText;
            expect(
              readerTextQuoteKey(
                text?.slice(mark.startOffset, mark.endOffset) ?? "",
              ),
            ).toBe(readerTextQuoteKey(mark.quote));
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("a short library mark tolerates wider spaces but keeps its word breaks", () => {
    const stored = {
      id: "m-1",
      groupId: null,
      origin: "earlier_reading",
      blockAnchorId: "b-7",
      startOffset: 8,
      endOffset: 14,
      quote: "12/ 34",
      quotePrefix: "sp. zn. ",
      quoteSuffix: " nájem",
    } as const;
    const [joined] = placeInheritedLibraryMarks(
      [stored],
      [paragraph(0, "sp. zn. 12/34 nájem")],
    );
    expect(joined?.placement).toEqual({
      status: "unplaced",
      reason: "quote_not_found",
    });
    const [mark] = placeInheritedLibraryMarks(
      [stored],
      [paragraph(0, "sp. zn. 12/  34 nájem")],
    );
    expect(mark).toMatchObject({
      blockAnchorId: "b-0",
      startOffset: 8,
      endOffset: 15,
      placement: { status: "placed" },
    });
  });
});

test("an earlier reading cannot place a short mark without context inside a line even at the same offsets", () => {
  const [mark] = placeInheritedLibraryMarks(
    [
      {
        id: "m",
        groupId: null,
        origin: "earlier_reading",
        blockAnchorId: "b-0",
        startOffset: 4,
        endOffset: 8,
        quote: "rent",
        quotePrefix: "",
        quoteSuffix: "",
      },
    ],
    [paragraph(0, "The rent fell.")],
  );
  expect(mark?.placement).toEqual({
    status: "unplaced",
    reason: "quote_not_found",
  });
});
