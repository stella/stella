import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  groupAcross,
  LARGE_LEAD_SENTENCE_MAX_CHARS,
  leadSentenceSize,
  sectionSignRanges,
} from "./lead-sentence.logic";

describe("the leading sentence's size", () => {
  test("a sentence is large up to the limit and set like the decision past it", () => {
    expect(leadSentenceSize(LARGE_LEAD_SENTENCE_MAX_CHARS)).toBe("large");
    expect(leadSentenceSize(LARGE_LEAD_SENTENCE_MAX_CHARS + 1)).toBe("reading");
  });

  test("the lengths courts publish fall clear of the limit on their own side", () => {
    // One sentence; then the shortest, a middling and the longest of the
    // sentences that run to whole paragraphs.
    expect([170, 649, 817, 2443].map(leadSentenceSize)).toEqual([
      "large",
      "reading",
      "reading",
      "reading",
    ]);
  });
});

describe("section signs", () => {
  const kept = (text: string) =>
    sectionSignRanges(text).map(({ end, start }) => text.slice(start, end));

  test("a sign keeps its number, and nothing past it", () => {
    expect(kept("ručení podle § 159 odst. 3 a §§ 52a, 53 o. z.")).toEqual([
      "§ 159",
      "§§ 52a",
    ]);
    expect(kept("the § sign, §159 and Section 12")).toEqual([]);
  });

  test("a range over a boundary has its pieces in one group, and no text is lost", async () => {
    const pieces = fc.array(
      fc.record({
        cuttable: fc.boolean(),
        text: fc
          .array(
            fc.constantFrom(
              "§",
              "§§",
              " ",
              "\u00A0",
              "\n",
              "159",
              "3a",
              "podle",
              ".",
            ),
            { maxLength: 6 },
          )
          .map((parts) => parts.join("")),
      }),
      { maxLength: 8 },
    );
    await assertProperty(
      "a range over a boundary has its pieces in one group, and no text is lost",
      fc.property(pieces, (source) => {
        const text = source.map((piece) => piece.text).join("");
        let end = 0;
        const placed = source.map(({ cuttable, text: { length } }) => {
          const start = end;
          end += length;
          return { cuttable, end, start };
        });
        const ranges = sectionSignRanges(text);
        const groups = groupAcross({
          cut: (piece, at) =>
            piece.cuttable
              ? [
                  { ...piece, end: at },
                  { ...piece, start: at },
                ]
              : null,
          pieces: placed,
          ranges,
        });
        expect(
          groups
            .flat()
            .map((piece) => text.slice(piece.start, piece.end))
            .join(""),
        ).toBe(text);
        const spans = groups.map((group) => ({
          end: group.at(-1)?.end ?? 0,
          start: group.at(0)?.start ?? 0,
        }));
        for (const range of ranges) {
          expect(
            spans.some(
              (span) => span.start <= range.start && range.end <= span.end,
            ),
          ).toBe(true);
        }
        // Nothing is held together but what a range runs across.
        for (const [index, group] of groups.entries()) {
          if (group.length > 1) {
            const span = spans.at(index);
            expect(
              ranges.some(
                (range) =>
                  span !== undefined &&
                  range.start < span.end &&
                  range.end > span.start,
              ),
            ).toBe(true);
          }
        }
      }),
    );
  });
});
