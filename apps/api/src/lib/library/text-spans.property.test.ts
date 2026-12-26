import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { type OffsetSpan, outsideSpans } from "./text-spans";

const spansUpTo = (length: number) =>
  fc
    .tuple(fc.nat({ max: length }), fc.nat({ max: length }))
    .map(([left, right]) => ({
      start: Math.min(left, right),
      end: Math.max(left, right),
    }));

/** Spans that count how often an offset of theirs is read. */
const counted = (spans: readonly OffsetSpan[], work: { reads: number }) =>
  spans.map((span) => ({
    get start() {
      work.reads += 1;
      return span.start;
    },
    get end() {
      work.reads += 1;
      return span.end;
    },
  }));

describe("items outside spans", () => {
  test("library items outside spans are those no span overlaps", async () => {
    await assertProperty(
      "library items outside spans are those no span overlaps",
      fc.property(
        fc.array(spansUpTo(40), { maxLength: 12 }),
        fc.array(spansUpTo(40), { maxLength: 12 }),
        (unordered, spans) => {
          const items = unordered.toSorted(
            (left, right) => left.start - right.start,
          );
          expect(outsideSpans(items, spans)).toEqual(
            items.filter(
              ({ start, end }) =>
                !spans.some((span) => start < span.end && span.start < end),
            ),
          );
        },
      ),
    );
  });

  test("grows linearly with the citations of a text", () => {
    const readsOf = (times: number): number => {
      const work = { reads: 0 };
      const at = (offset: number) =>
        Array.from({ length: times }, (_, index) => ({
          start: index * 10 + offset,
          end: index * 10 + offset + 4,
        }));
      // Every second item lies in a span, and spans come last to first.
      const items = [...at(0), ...at(5)].toSorted(
        (left, right) => left.start - right.start,
      );
      const kept = outsideSpans(
        counted(items, work),
        counted(at(0).toReversed(), work),
      );
      expect(kept).toHaveLength(times);
      return work.reads;
    };
    expect(readsOf(600)).toBeLessThanOrEqual(2 * readsOf(300) + 16);
  });
});
