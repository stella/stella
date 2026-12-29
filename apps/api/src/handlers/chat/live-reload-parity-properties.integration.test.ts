import { describe, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import {
  conversationCommands,
  conversationsProperty,
  registerLiveReloadParityFixture,
} from "@/api/tests/helpers/live-reload-parity-suite";

registerLiveReloadParityFixture(import.meta.path);

describe("a conversation's live view", () => {
  // PR CI runs the seeded budget; the nightly sweep
  // (`PROPERTY_TEST_NUM_RUNS_FACTOR`) runs it ten times over with fresh seeds.
  test(
    "matches a reload and the ledger after every step of any conversation",
    async () => {
      await assertProperty(
        "matches a reload and the ledger after every step of any conversation",
        conversationsProperty(
          fc.commands(conversationCommands, { maxCommands: 6 }),
        ),
        { numRuns: 25 },
      );
    },
    propertyTestTimeout(240_000),
  );
});
