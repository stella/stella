import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("reports direct analytics capture inside query functions", async () => {
  expect(
    await lintSingleRule(
      "no-raw-query-error-capture",
      `const first = { queryFn: async () => {
  getAnalytics().captureError(error);
} };
const second = { queryFn: function () {
  analytics.captureError(error);
} };`,
    ),
  ).toEqual([2, 5]);
});

test("accepts captures owned by the query error boundary", async () => {
  expect(
    await lintSingleRule(
      "no-raw-query-error-capture",
      `const options = { queryFn: async () => {
  captureQueryError(error, owner);
} };`,
    ),
  ).toEqual([]);
});

test("allows direct analytics capture outside query functions", async () => {
  expect(
    await lintSingleRule(
      "no-raw-query-error-capture",
      `const onError = () => getAnalytics().captureError(error);
const options = { mutationFn: async () => analytics.captureError(error) };`,
    ),
  ).toEqual([]);
});

test("follows same-file helpers a query function runs", async () => {
  expect(
    await lintSingleRule(
      "no-raw-query-error-capture",
      `const load = async () => {
  getAnalytics().captureError(error);
};
function parse(value) {
  analytics?.captureError(error);
}
const outer = async () => parse(await load());
const first = { queryFn: async () => await outer() };
const direct = async () => { analytics["captureError"](error); };
const second = { queryFn: direct };`,
    ),
  ).toEqual([2, 5, 9]);
});

test("follows aliases of a helper to the query function", async () => {
  expect(
    await lintSingleRule(
      "no-raw-query-error-capture",
      `const load = async () => {
  analytics.captureError(error);
};
const read = load;
const again = read;
const first = { queryFn: again };
function parse(value) {
  analytics.captureError(error);
}
const decode = parse;
const second = { queryFn: async () => decode(await fetchRow()) };`,
    ),
  ).toEqual([2, 8]);
});

test("does not take a call's result for the function passed to it", async () => {
  expect(
    await lintSingleRule(
      "no-raw-query-error-capture",
      `const report = () => analytics.captureError(error);
const save = report;
const stop = subscribe(report);
const write = { mutationFn: async () => save() };
const read = { queryFn: async () => stop };`,
    ),
  ).toEqual([]);
});

test("allows direct capture in helpers no query function runs", async () => {
  expect(
    await lintSingleRule(
      "no-raw-query-error-capture",
      `const report = () => analytics.captureError(error);
const again = () => { report(); again(); };
const save = { mutationFn: async () => again() };
const read = { queryFn: async () => { captureQueryError(error, owner); } };`,
    ),
  ).toEqual([]);
});
