import { describe, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import {
  conversationCommands,
  conversationsProperty,
  messagePastCardsCommand,
  registerLiveReloadParityFixture,
} from "@/api/tests/helpers/live-reload-parity-suite";

registerLiveReloadParityFixture(import.meta.path);

describe("a conversation's live view", () => {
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
