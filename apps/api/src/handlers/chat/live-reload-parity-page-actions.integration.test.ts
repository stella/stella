import { describe, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import {
  conversationsProperty,
  mixedCallsArb,
  pageActionCommandsOf,
  registerLiveReloadParityFixture,
  runsOf,
} from "@/api/tests/helpers/live-reload-parity-suite";

registerLiveReloadParityFixture(import.meta.path);

describe("a conversation's live view", () => {
  test(
    "matches a reload and the ledger after every action the page offers",
    async () => {
      await assertProperty(
        "matches a reload and the ledger after every action the page offers",
        conversationsProperty(
          fc.commands(pageActionCommandsOf(runsOf(mixedCallsArb)), {
            maxCommands: 6,
          }),
        ),
        { numRuns: 25 },
      );
    },
    propertyTestTimeout(240_000),
  );
});
