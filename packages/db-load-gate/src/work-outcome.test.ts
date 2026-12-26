import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { nextBackoff, retryDelayMs } from "./work-outcome";

const now = new Date("2026-12-09T10:00:00Z");

const options = fc.record({
  baseMs: fc.integer({ min: 1, max: 600_000 }),
  // Any cap at or above the base, not only a whole multiple of it.
  capExtraMs: fc.integer({ min: 0, max: 600_000_000 }),
  backoffsBeforeQuarantine: fc.integer({ min: 0, max: 20 }),
  quarantine: fc.constantFrom("timed" as const, "untimed" as const),
});

test("backoffs double from the base, never shorter than it nor past the cap, then quarantine", async () => {
  await assertProperty(
    "backoffs double from the base, never shorter than it nor past the cap, then quarantine",
    fc.property(
      options,
      ({ baseMs, capExtraMs, backoffsBeforeQuarantine, quarantine }) => {
        const capMs = baseMs + capExtraMs;
        let previous = 0;
        // Each failure feeds the count the last outcome returned back in,
        // as a queue's durable state does.
        let failuresBefore = 0;
        while (failuresBefore < backoffsBeforeQuarantine + 3) {
          const outcome = nextBackoff({
            reason: "test",
            failuresBefore,
            baseMs,
            capMs,
            backoffsBeforeQuarantine,
            quarantine,
            now,
          });
          expect(outcome.attempts).toBe(failuresBefore + 1);
          failuresBefore = outcome.attempts;
          if (outcome.attempts > backoffsBeforeQuarantine) {
            expect(outcome.type).toBe("quarantine");
            expect(outcome.retryNotBefore?.getTime() ?? null).toBe(
              quarantine === "timed" ? now.getTime() + capMs : null,
            );
            continue;
          }
          expect(outcome.type).toBe("backoff");
          const delay =
            (outcome.retryNotBefore?.getTime() ?? 0) - now.getTime();
          // The first backoff is the base; each later one doubles the last,
          // until the cap holds it.
          expect(delay).toBe(
            outcome.attempts === 1 ? baseMs : Math.min(2 * previous, capMs),
          );
          expect(delay).toBeGreaterThanOrEqual(baseMs);
          expect(delay).toBeLessThanOrEqual(capMs);
          expect(delay).toBeGreaterThanOrEqual(previous);
          expect(delay).toBe(
            retryDelayMs({ attempts: outcome.attempts, baseMs, capMs }),
          );
          previous = delay;
        }
      },
    ),
  );
});

test("any number of failures in a row backs off exactly the cap, never past it", async () => {
  await assertProperty(
    "any number of failures in a row backs off exactly the cap, never past it",
    fc.property(
      fc.integer({ min: 1, max: 600_000 }),
      fc.integer({ min: 0, max: 600_000_000 }),
      fc.integer({ min: 64, max: Number.MAX_SAFE_INTEGER }),
      (baseMs, capExtraMs, attempts) => {
        const capMs = baseMs + capExtraMs;
        expect(retryDelayMs({ attempts, baseMs, capMs })).toBe(capMs);
      },
    ),
  );
  // A count far past any doubling, still short of the quarantine.
  const outcome = nextBackoff({
    reason: "test",
    failuresBefore: 1999,
    baseMs: 30_000,
    capMs: 1_800_000,
    backoffsBeforeQuarantine: 5000,
    quarantine: "timed",
    now,
  });
  expect(outcome).toMatchObject({ type: "backoff", attempts: 2000 });
  expect((outcome.retryNotBefore?.getTime() ?? 0) - now.getTime()).toBe(
    1_800_000,
  );
});

test("a failure count or bounds out of range are refused", () => {
  const valid = {
    reason: "test",
    failuresBefore: 0,
    baseMs: 1000,
    capMs: 8000,
    backoffsBeforeQuarantine: 5,
    quarantine: "timed" as const,
    now,
  };
  for (const invalid of [
    { failuresBefore: -1 },
    { failuresBefore: 1.5 },
    { baseMs: 0 },
    { capMs: 999 },
    { backoffsBeforeQuarantine: -1 },
    { now: new Date(Number.NaN) },
  ]) {
    expect(() => nextBackoff({ ...valid, ...invalid })).toThrow(
      "nextBackoff needs",
    );
  }
  for (const attempts of [0, 1.5]) {
    expect(() => retryDelayMs({ attempts, baseMs: 1000, capMs: 8000 })).toThrow(
      "retryDelayMs needs",
    );
  }
  // The last valid instant cannot carry a backoff past it.
  expect(() => nextBackoff({ ...valid, now: new Date(8.64e15) })).toThrow(
    "past the range of a Date",
  );
});
