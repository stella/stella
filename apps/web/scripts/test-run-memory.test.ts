import { expect, test } from "bun:test";

import { testRunMemoryLines } from "./test-run-memory";

const GIB = 1024 ** 3;

test("a run prints its peak, and a warning from 85% of its limit", () => {
  expect(
    testRunMemoryLines({
      label: "unit-1",
      peakBytes: 5.09 * GIB,
      limitBytes: 6 * GIB,
    }),
  ).toEqual(["web test suite: unit-1, peak 5.09 of 6.00 GiB"]);
  const near = testRunMemoryLines({
    label: "unit-1",
    peakBytes: 5.1 * GIB,
    limitBytes: 6 * GIB,
  });
  expect(near).toHaveLength(2);
  expect(near[1]).toStartWith(
    "::warning title=Web test run near its memory limit::unit-1: peak 5.10 of 6.00 GiB (85%).",
  );
});
