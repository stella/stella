import { expect, test } from "bun:test";

import { SAVE_RETRY_MAX_MS, saveRetryDelayMs } from "./checkpoint-retry.logic";

const LATEST = 1 - Number.EPSILON;

test("the pauses between retries grow to a minute and stay there", () => {
  for (const random of [0, 0.5, LATEST]) {
    const pauses = Array.from({ length: 40 }, (_, index) =>
      saveRetryDelayMs(index + 1, random),
    );
    expect(pauses).toEqual(pauses.toSorted((a, b) => a - b));
    expect(pauses.at(0)).toBeGreaterThanOrEqual(1000);
    expect(pauses.at(0)).toBeLessThan(3000);
    expect(pauses.at(-1)).toBe(SAVE_RETRY_MAX_MS);
  }
});

test("documents that failed together do not come back together", () => {
  expect(saveRetryDelayMs(1, 0)).toBeLessThan(saveRetryDelayMs(1, LATEST));
});
