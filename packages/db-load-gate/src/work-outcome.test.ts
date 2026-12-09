import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { nextBackoff } from "./work-outcome";

const now = new Date("2026-12-09T10:00:00Z");

const options = fc.record({
  baseMs: fc.integer({ min: 1, max: 600_000 }),
  // Any cap at or above the base, not only a whole multiple of it.
  capExtraMs: fc.integer({ min: 0, max: 600_000_000 }),
  backoffsBeforeQuarantine: fc.integer({ min: 0, max: 20 }),
  quarantine: fc.constantFrom("timed" as const, "untimed" as const),
});

test("backoffs double from the base, never shorter than it nor past the cap, then quarantine", () => {
  assertProperty(
    "backoffs double from the base, never shorter than it nor past the cap, then quarantine",
    fc.property(
      options,
      ({ baseMs, capExtraMs, backoffsBeforeQuarantine, quarantine }) => {
        const capMs = baseMs + capExtraMs;
        let previous = 0;
        for (
          let attempts = 1;
          attempts <= backoffsBeforeQuarantine + 3;
          attempts++
        ) {
          const outcome = nextBackoff({
            reason: "test",
            attempts,
            baseMs,
            capMs,
            backoffsBeforeQuarantine,
            quarantine,
            now,
          });
          expect(outcome.attempts).toBe(attempts);
          if (attempts > backoffsBeforeQuarantine) {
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
            attempts === 1 ? baseMs : Math.min(2 * previous, capMs),
          );
          expect(delay).toBeGreaterThanOrEqual(baseMs);
          expect(delay).toBeLessThanOrEqual(capMs);
          expect(delay).toBeGreaterThanOrEqual(previous);
          previous = delay;
        }
      },
    ),
  );
});

test("a failure count or bounds out of range are refused", () => {
  const valid = {
    reason: "test",
    attempts: 1,
    baseMs: 1000,
    capMs: 8000,
    backoffsBeforeQuarantine: 5,
    quarantine: "timed" as const,
    now,
  };
  for (const invalid of [
    { attempts: 0 },
    { attempts: 1.5 },
    { baseMs: 0 },
    { capMs: 999 },
    { backoffsBeforeQuarantine: -1 },
    { now: new Date(Number.NaN) },
  ]) {
    expect(() => nextBackoff({ ...valid, ...invalid })).toThrow(
      "nextBackoff needs",
    );
  }
  // The last valid instant cannot carry a backoff past it.
  expect(() => nextBackoff({ ...valid, now: new Date(8.64e15) })).toThrow(
    "past the range of a Date",
  );
});
