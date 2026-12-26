import { describe, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import {
  conversationCommands,
  conversationsProperty,
  messagePastCardsCommand,
  mixedCallsArb,
  pageActionCommandsOf,
  registerLiveReloadParityFixture,
  runsOf,
} from "@/api/tests/helpers/live-reload-parity-suite";

// The live view suite's whole-conversation properties. Its other tests run
// in the shard files `live-reload-parity-shards.ts` lists.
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

  test(
    "matches a reload and the ledger when a new message is typed past waiting cards",
    async () => {
      await assertProperty(
        "matches a reload and the ledger when a new message is typed past waiting cards",
        conversationsProperty(
          fc.commands([...conversationCommands, messagePastCardsCommand], {
            maxCommands: 6,
          }),
        ),
        { numRuns: 25 },
      );
    },
    propertyTestTimeout(240_000),
  );
});
