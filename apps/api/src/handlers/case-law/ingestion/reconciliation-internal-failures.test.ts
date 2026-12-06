import { expect, test } from "bun:test";

import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";

import { initialReconciliationFailures } from "./reconciliation-internal-failures";

test("a successful item, a different internal class or an upstream failure ends the initial sample", () => {
  const upstream = new AdapterFetchError({
    message: "publisher unavailable",
    adapterKey: "fixture",
    cursor: null,
    httpStatus: 503,
  });
  for (const second of [
    undefined,
    new RangeError("different defect"),
    upstream,
  ]) {
    const sample = initialReconciliationFailures(2);
    sample.observe(new TypeError("first defect"));
    expect(sample.completeItem()).toBeUndefined();
    if (second !== undefined) {
      sample.observe(second);
    }
    expect(sample.completeItem()).toBeUndefined();
    sample.observe(new TypeError("later defect"));
    expect(sample.completeItem()).toBeUndefined();
    sample.observe(new TypeError("same later defect"));
    expect(sample.completeItem()).toBeUndefined();
  }
});
