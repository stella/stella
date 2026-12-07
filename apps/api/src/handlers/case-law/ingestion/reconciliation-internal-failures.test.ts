import { expect, test } from "bun:test";

import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";

import {
  initialReconciliationFailures,
  ReconciliationRepeatedInternalFailure,
} from "./reconciliation-internal-failures";

test("the initial sample stops at its limit for matching internal failures", () => {
  const sample = initialReconciliationFailures(3);
  for (const message of ["first failure", "second failure"]) {
    sample.observe(new TypeError(message));
    expect(sample.completeItem()).toBeUndefined();
  }
  sample.observe(new TypeError("third failure"));
  const stop = sample.completeItem();
  expect(stop).toBeInstanceOf(ReconciliationRepeatedInternalFailure);
  expect(stop).toMatchObject({ failedItems: 3, failureClass: "TypeError" });
});

test("SQLSTATE identifies failures across different error classes", () => {
  const sample = initialReconciliationFailures(2);
  sample.observe(Object.assign(new TypeError("first"), { errno: "23505" }));
  expect(sample.completeItem()).toBeUndefined();
  sample.observe(Object.assign(new RangeError("second"), { code: "23505" }));
  const stop = sample.completeItem();
  expect(stop).toBeInstanceOf(ReconciliationRepeatedInternalFailure);
  expect(stop).toMatchObject({ failedItems: 2, failureClass: "23505" });
});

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
    new Error("wrapped failure", { cause: "unclassified cause" }),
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

test("an internal failure without a class disables the sample", () => {
  const sample = initialReconciliationFailures(2);
  sample.observe("first unclassified failure");
  expect(sample.completeItem()).toBeUndefined();
  sample.observe("second unclassified failure");
  expect(sample.completeItem()).toBeUndefined();
  sample.observe(new TypeError("later failure"));
  expect(sample.completeItem()).toBeUndefined();
  sample.observe(new TypeError("same later failure"));
  expect(sample.completeItem()).toBeUndefined();
});
