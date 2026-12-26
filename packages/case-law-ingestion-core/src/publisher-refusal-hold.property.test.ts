import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  endedPublisherRefusalHold,
  nextPublisherRefusalHold,
  PUBLISHER_REFUSAL_BASE_HOLD_MS,
  PUBLISHER_REFUSAL_MAX_HOLD_MS,
  PUBLISHER_REFUSAL_RUN,
  PUBLISHER_REFUSAL_UNTIL,
  publisherRefusalHoldUntil,
} from "./publisher-refusal-hold";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 7, 20);

type Refusal = { retryAfterMs: number | null; minimumHoldMs?: number };

/** Refuse again the moment each hold ends; the stored row is all that carries over. */
const holdsOf = (refusals: readonly Refusal[]) => {
  let config: Record<string, unknown> = {};
  let nowMs = NOW;
  return refusals.map(({ minimumHoldMs, retryAfterMs }) => {
    const { run, untilMs } = nextPublisherRefusalHold({
      config,
      nowMs,
      retryAfterMs,
      minimumHoldMs,
    });
    const heldMs = untilMs - nowMs;
    config = {
      [PUBLISHER_REFUSAL_UNTIL]: untilMs,
      [PUBLISHER_REFUSAL_RUN]: run,
    };
    nowMs = untilMs;
    return heldMs;
  });
};

test("a refusal without Retry-After holds 15 minutes, doubling to 6 hours", () => {
  expect(
    holdsOf(Array.from({ length: 8 }, () => ({ retryAfterMs: null }))).map(
      (held) => held / MINUTE,
    ),
  ).toEqual([15, 30, 60, 120, 240, 360, 360, 360]);
});

test("the first hold follows Retry-After, and a publisher that refuses again is asked less often than it says", () => {
  expect(
    holdsOf([
      { retryAfterMs: 2 * MINUTE },
      { retryAfterMs: 2 * MINUTE },
      { retryAfterMs: 24 * 60 * MINUTE },
    ]).map((held) => held / MINUTE),
  ).toEqual([2, 30, 24 * 60]);
});

test("a source's fixed hold neither doubles nor shortens", () => {
  const minimumHoldMs = 7 * 24 * 60 * MINUTE;
  expect(
    holdsOf([
      { retryAfterMs: null, minimumHoldMs },
      { retryAfterMs: MINUTE, minimumHoldMs },
      { retryAfterMs: null, minimumHoldMs },
    ]),
  ).toEqual([minimumHoldMs, minimumHoldMs, minimumHoldMs]);
});

test("a stored deadline from before the refusal count starts a new run", () => {
  expect(
    nextPublisherRefusalHold({
      config: { [PUBLISHER_REFUSAL_UNTIL]: NOW - 1 },
      nowMs: NOW,
      retryAfterMs: null,
      minimumHoldMs: undefined,
    }),
  ).toEqual({
    untilMs: NOW + PUBLISHER_REFUSAL_BASE_HOLD_MS,
    run: { refusals: 1, sinceMs: NOW },
  });
});

test("waiting out the gate's own hold keeps its deadline and counts no refusal", () => {
  const gateUntilMs = NOW + MINUTE;
  const wait = nextPublisherRefusalHold({
    config: {},
    nowMs: NOW,
    retryAfterMs: null,
    gateRemainingMs: MINUTE,
    minimumHoldMs: undefined,
    unasked: true,
  });
  expect(wait).toEqual({
    untilMs: gateUntilMs,
    run: { refusals: 0, sinceMs: NOW },
  });
  expect(
    nextPublisherRefusalHold({
      config: {
        [PUBLISHER_REFUSAL_UNTIL]: wait.untilMs,
        [PUBLISHER_REFUSAL_RUN]: wait.run,
      },
      nowMs: gateUntilMs,
      retryAfterMs: null,
      minimumHoldMs: undefined,
    }),
  ).toEqual({
    untilMs: gateUntilMs + PUBLISHER_REFUSAL_BASE_HOLD_MS,
    run: { refusals: 1, sinceMs: NOW },
  });
});

test("a refusal never shortens an open hold, never counts twice in one, and always ends", async () => {
  await assertProperty(
    "a refusal never shortens an open hold, never counts twice in one, and always ends",
    fc.property(
      fc.record({
        untilMs: fc.integer({ min: NOW - 1e9, max: NOW + 1e9 }),
        refusals: fc.integer({ min: 1, max: 5000 }),
        retryAfterMs: fc.option(fc.integer({ min: -1e6, max: 1e9 })),
        gateRemainingMs: fc.option(fc.integer({ min: -1e9, max: 1e9 }), {
          nil: undefined,
        }),
      }),
      ({ gateRemainingMs, refusals, retryAfterMs, untilMs }) => {
        const config = {
          [PUBLISHER_REFUSAL_UNTIL]: untilMs,
          [PUBLISHER_REFUSAL_RUN]: { refusals, sinceMs: NOW - 1 },
        };
        const next = nextPublisherRefusalHold({
          config,
          nowMs: NOW,
          retryAfterMs,
          gateRemainingMs,
          minimumHoldMs: undefined,
        });
        const open = publisherRefusalHoldUntil(config, NOW);
        expect(next.run).toEqual({
          refusals: open === undefined ? refusals + 1 : refusals,
          sinceMs: NOW - 1,
        });
        expect(next.untilMs).toBeGreaterThan(NOW);
        expect(next.untilMs).toBeGreaterThanOrEqual(open ?? 0);
        expect(next.untilMs).toBeLessThanOrEqual(
          Math.max(
            NOW + PUBLISHER_REFUSAL_MAX_HOLD_MS,
            NOW + (retryAfterMs ?? 0),
            NOW + (gateRemainingMs ?? 0),
            open ?? 0,
          ),
        );
        // A stored hold is either running or ended, never neither.
        expect(endedPublisherRefusalHold(config, NOW) === undefined).toBe(
          open !== undefined,
        );
      },
    ),
  );
});

test("only the database's clock sets a deadline: the hold moves with it", async () => {
  await assertProperty(
    "only the database's clock sets a deadline: the hold moves with it",
    fc.property(
      fc.record({
        shiftMs: fc.integer({ min: -1e9, max: 1e9 }),
        gateRemainingMs: fc.option(fc.integer({ min: -1e9, max: 1e9 }), {
          nil: undefined,
        }),
        retryAfterMs: fc.option(fc.integer({ min: 0, max: 1e9 })),
        unasked: fc.boolean(),
      }),
      ({ gateRemainingMs, retryAfterMs, shiftMs, unasked }) => {
        const holdAt = (nowMs: number) =>
          nextPublisherRefusalHold({
            config: {},
            nowMs,
            retryAfterMs,
            gateRemainingMs,
            minimumHoldMs: undefined,
            unasked,
          });
        const here = holdAt(NOW);
        const there = holdAt(NOW + shiftMs);
        // An unasked wait with no gate stores no deadline at all.
        if (unasked && gateRemainingMs === undefined) {
          expect([here.untilMs, there.untilMs]).toEqual([0, 0]);
          return;
        }
        expect(there.untilMs - here.untilMs).toBe(shiftMs);
      },
    ),
  );
});
