import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  createRejoinBackoff,
  REJOIN_BASE_DELAY_MS,
  REJOIN_MAX_DELAY_MS,
} from "./folio-collaboration-rejoin-backoff";

const step = fc.record({
  /** What passed before the next join, waiting for its turn not included. */
  idleMs: fc.integer({ min: -20_000, max: 20_000 }),
  answerMs: fc.nat({ max: 10_000 }),
  synced: fc.boolean(),
});

test("joins without a synced connection keep further and further apart", async () => {
  await assertProperty(
    "joins without a synced connection keep further and further apart",
    fc.property(fc.array(step, { maxLength: 60 }), (steps) => {
      let clock = 0;
      let answeredAt = 0;
      let unsynced = 0;
      const backoff = createRejoinBackoff({ now: () => clock });
      for (const { answerMs, idleMs, synced } of steps) {
        clock += idleMs;
        const waitMs = backoff.remainingMs();
        expect(waitMs).toBeGreaterThanOrEqual(0);
        expect(waitMs).toBeLessThanOrEqual(REJOIN_MAX_DELAY_MS);
        clock += waitMs;
        if (unsynced === 0) {
          expect(waitMs).toBe(0);
        } else {
          expect(clock - answeredAt).toBeGreaterThanOrEqual(
            // A clock set back still leaves the whole delay from then on.
            Math.min(
              REJOIN_BASE_DELAY_MS * 2 ** (unsynced - 1),
              REJOIN_MAX_DELAY_MS,
            ) + Math.min(0, idleMs),
          );
        }
        clock += answerMs;
        answeredAt = clock;
        backoff.answered();
        unsynced += 1;
        if (synced) {
          backoff.reset();
          unsynced = 0;
        }
      }
    }),
  );
});
