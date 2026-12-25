import { expect, test } from "bun:test";

import { DAY_IN_MS } from "@stll/time";

import { retryAfterHeaderValue } from "@/api/http/retry-after";

test.each([
  undefined,
  0,
  -1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
])("omits Retry-After for unusable delay %o", (delay) => {
  expect(retryAfterHeaderValue(delay)).toBeUndefined();
});

test.each([DAY_IN_MS, DAY_IN_MS + 60_000, 1e30, Number.MAX_VALUE])(
  "caps Retry-After at one day without overflow for %s",
  (delay) => {
    const header = retryAfterHeaderValue(delay);
    expect(header).toBe("86400");
    expect(header).toMatch(/^\d+$/u);
  },
);

test("formats positive sub-day delays as whole seconds", () => {
  const header = retryAfterHeaderValue(2000);
  expect(header).toMatch(/^\d+$/u);
  expect(Number(header)).toBeGreaterThanOrEqual(2);
  expect(Number(header)).toBeLessThanOrEqual(3);
});
