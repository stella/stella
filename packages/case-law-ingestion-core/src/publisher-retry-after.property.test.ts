import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  PUBLISHER_REFUSAL_MIN_HOLD_MS,
  publisherRetryDelay,
} from "./publisher-retry-after";

const NOW = new Date("2026-10-02T00:00:00Z").getTime();

test("a refusal holds the publisher at least its minimum and within the jitter window", async () => {
  await assertProperty(
    "a refusal holds the publisher at least its minimum and within the jitter window",
    fc.property(
      fc.integer({ min: 0, max: 40 }),
      fc.double({ min: 0, max: 0.999999, noNaN: true }),
      (attempt, random) => {
        const hold = publisherRetryDelay({
          attempt,
          retryAfter: null,
          now: NOW,
          random,
          minMs: PUBLISHER_REFUSAL_MIN_HOLD_MS,
        });
        expect(hold).toBeGreaterThanOrEqual(PUBLISHER_REFUSAL_MIN_HOLD_MS);
        expect(hold).toBeLessThanOrEqual(
          Math.min(300_000, 2000 * 2 ** attempt),
        );
      },
    ),
    { numRuns: 100 },
  );
});
