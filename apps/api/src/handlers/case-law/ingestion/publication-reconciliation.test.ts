import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { classifyCountedPublicationRange } from "./publication-reconciliation";

test("an older range whose remaining items are terminal enters settled rechecks", () => {
  const row = {
    slice: "0000pub:2025-01",
    reported: 10,
    collected: 9,
    checkedAt: new Date(0),
  };
  expect(classifyCountedPublicationRange(row, 1, 100, false)).toEqual({
    type: "settled-recheck",
    row,
  });
});

test("every counted publication range belongs to exactly one state", () => {
  assertProperty(
    "every counted publication range belongs to exactly one state",
    fc.property(
      fc.nat(50),
      fc.nat(50),
      fc.nat(50),
      fc.boolean(),
      fc.boolean(),
      (reported, collected, terminal, stale, isTip) => {
        const row = {
          slice: "0000pub:2025-01",
          reported,
          collected,
          checkedAt: new Date(stale ? 0 : 100),
        };
        const gap = reported > collected + terminal;
        const membership = [
          gap && stale,
          gap && !stale,
          !gap && isTip,
          !gap && !isTip,
        ];
        const states = ["short", "waiting", "settled-tip", "settled-recheck"];
        expect(states.filter((_, index) => membership[index])).toEqual([
          classifyCountedPublicationRange(row, terminal, 100, isTip).type,
        ]);
      },
    ),
  );
});
