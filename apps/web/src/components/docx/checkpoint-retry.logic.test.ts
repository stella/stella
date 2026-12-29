import { expect, test } from "bun:test";

import {
  ASKED_WAIT_MAX_MS,
  SAVE_RETRY_MAX_MS,
  saveRetryDelayMs,
} from "./checkpoint-retry.logic";

const LATEST = 1 - Number.EPSILON;
const failed = (failures: number) => ({ askedWaitMs: null, failures });

test("the pauses between retries grow to a minute and stay there", () => {
  for (const random of [0, 0.5, LATEST]) {
    const pauses = Array.from({ length: 40 }, (_, index) =>
      saveRetryDelayMs(failed(index + 1), random),
    );
    expect(pauses).toEqual(pauses.toSorted((a, b) => a - b));
    expect(pauses.at(0)).toBeGreaterThanOrEqual(1000);
    expect(pauses.at(0)).toBeLessThan(3000);
    expect(pauses.at(-1)).toBeGreaterThan(SAVE_RETRY_MAX_MS / 2);
    expect(pauses.at(-1)).toBeLessThanOrEqual(SAVE_RETRY_MAX_MS);
  }
});

test("documents that failed together do not come back together", () => {
  for (const askedWaitMs of [null, 40_000, Number.MAX_SAFE_INTEGER]) {
    for (const failures of [1, 7, 40]) {
      const waiting = { askedWaitMs, failures };
      expect(saveRetryDelayMs(waiting, 0)).toBeLessThan(
        saveRetryDelayMs(waiting, LATEST),
      );
    }
  }
});

test("a wait the server asks for is kept, up to a limit, and shortens no pause", () => {
  for (const failures of [1, 3, 40]) {
    const pause = saveRetryDelayMs(failed(failures), 0);
    for (const askedWaitMs of [0, 40_000, ASKED_WAIT_MAX_MS]) {
      expect(saveRetryDelayMs({ askedWaitMs, failures }, 0)).toBe(
        Math.max(pause, askedWaitMs),
      );
    }
    expect(
      saveRetryDelayMs({ askedWaitMs: Number.MAX_SAFE_INTEGER, failures }, 0),
    ).toBe(ASKED_WAIT_MAX_MS);
  }
});
