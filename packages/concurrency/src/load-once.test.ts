import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { loadOnce } from "./load-once";

test("callers share an attempt and retry together after a failure or refused value", async () => {
  const failure = new TypeError("initialization failed");
  let calls = 0;
  const load = loadOnce(
    async () => {
      calls += 1;
      if (calls === 1) {
        throw failure;
      }
      return calls;
    },
    (value) => value > 2,
  );
  const first = load();
  const second = load();
  expect(await Promise.all([first, second].map(rejectionOf))).toEqual([
    failure,
    failure,
  ]);
  expect(await Promise.all([load(), load()])).toEqual([2, 2]);
  expect(await Promise.all([load(), load()])).toEqual([3, 3]);
  expect(await load()).toBe(3);
  expect(calls).toBe(3);
});
