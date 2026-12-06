import { describe, expect, test } from "bun:test";

import {
  FAILURE_CLASS,
  failureBackoffMs,
  type FailureClass,
  stepFailureRun,
} from "./failure-backoff";

describe("failure backoff by class", () => {
  const SECOND = 1000;
  const HOUR = 60 * 60 * SECOND;
  const ladder = (failureClass: FailureClass, cycles: number) =>
    Array.from({ length: cycles }, (_unused, index) =>
      failureBackoffMs({ failures: index + 1, failureClass }),
    );

  test("a transient stop asks again at 10, 20, 40 seconds and then every minute", () => {
    expect(ladder(FAILURE_CLASS.TRANSIENT, 8)).toEqual(
      [10, 20, 40, 60, 60, 60, 60, 60].map((seconds) => seconds * SECOND),
    );
  });

  test("an unusable answer doubles up to an hour and stays there", () => {
    const delays = ladder(FAILURE_CLASS.UNUSABLE, 40);
    expect(delays.slice(0, 10)).toEqual(
      [10, 20, 40, 80, 160, 320, 640, 1280, 2560, 3600].map(
        (seconds) => seconds * SECOND,
      ),
    );
    expect(delays.slice(9).every((delayMs) => delayMs === HOUR)).toBe(true);
    // Never shorter than the transient ladder at the same count.
    const transient = ladder(FAILURE_CLASS.TRANSIENT, 40);
    for (const [index, delayMs] of delays.entries()) {
      expect(delayMs).toBeGreaterThanOrEqual(transient[index] ?? 0);
    }
  });

  test("every class has a ceiling, and a count below one is refused", () => {
    for (const failureClass of Object.values(FAILURE_CLASS)) {
      expect(
        failureBackoffMs({ failures: 1000, failureClass }),
      ).toBeLessThanOrEqual(HOUR);
    }
    for (const failures of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        failureBackoffMs({ failures, failureClass: FAILURE_CLASS.TRANSIENT }),
      ).toThrow("A failure backoff needs at least one failed cycle");
    }
  });

  test("a transient stop returns to the minute ceiling after prolonged unusable answers", () => {
    const failures = 7;
    expect(
      failureBackoffMs({ failures, failureClass: FAILURE_CLASS.UNUSABLE }),
    ).toBe(640 * SECOND);
    expect(
      stepFailureRun(
        {
          failures,
          failureClass: FAILURE_CLASS.UNUSABLE,
          classFailures: failures,
        },
        {},
      ),
    ).toEqual({
      run: {
        failures: failures + 1,
        failureClass: FAILURE_CLASS.TRANSIENT,
        classFailures: 1,
      },
      delayMs: 60 * SECOND,
    });
  });
});
