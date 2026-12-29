import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { sourceArrivalsSpans } from "@/api/lib/case-law/source-arrivals-refresh";
import {
  SOURCE_ARRIVALS_COUNT_SPAN_MS,
  SOURCE_ARRIVALS_WINDOW_MS,
} from "@/api/lib/case-law/source-arrivals-window";

test("the arrival spans tile the week before any count instant exactly", async () => {
  await assertProperty(
    "the arrival spans tile the week before any count instant exactly",
    fc.property(
      // Any millisecond instant from 2000 to 2100, aligned or not.
      fc.integer({ min: 946_684_800_000, max: 4_102_444_800_000 }),
      (instant) => {
        const now = new Date(instant);
        const spans = sourceArrivalsSpans(now);
        expect(spans.length).toBe(
          Math.ceil(SOURCE_ARRIVALS_WINDOW_MS / SOURCE_ARRIVALS_COUNT_SPAN_MS),
        );
        expect(spans.at(0)?.since.getTime()).toBe(
          instant - SOURCE_ARRIVALS_WINDOW_MS,
        );
        expect(spans.at(-1)?.until.getTime()).toBe(instant);
        for (const [index, span] of spans.entries()) {
          const length = span.until.getTime() - span.since.getTime();
          expect(length).toBeGreaterThan(0);
          expect(length).toBeLessThanOrEqual(SOURCE_ARRIVALS_COUNT_SPAN_MS);
          const next = spans[index + 1];
          if (next !== undefined) {
            expect(next.since.getTime()).toBe(span.until.getTime());
          }
        }
      },
    ),
  );
});
