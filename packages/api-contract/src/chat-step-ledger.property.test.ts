import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  CHAT_STEP_LEDGER_KEY,
  CHAT_STEP_LEDGER_LIMITS,
  readChatStepLedger,
  toChatStepAppRead,
} from "./chat-step-ledger";

const calls = [
  {
    tool: "search_case_law",
    queries: ["unfair dismissal"],
    filters: [],
    outcome: "nothingFound",
    found: [],
    foundOmitted: 0,
  },
];
const LIMIT = CHAT_STEP_LEDGER_LIMITS.appInputChars;

/** What a step's stored output says once `apps` was kept beside its calls. */
const reread = (apps: unknown) =>
  readChatStepLedger({
    [CHAT_STEP_LEDGER_KEY]: { apps, calls, callsOmitted: 2 },
  });

const input = fc.oneof(
  fc.dictionary(fc.string(), fc.jsonValue()),
  // Around the limit, in characters of the serialized object.
  fc
    .integer({ min: LIMIT - 20, max: LIMIT + 20 })
    .map((length) => ({ query: "x".repeat(length) })),
);

describe("the app reads a step keeps beside its calls", () => {
  test("never cost the step its calls, whatever a read was asked with", async () => {
    await assertProperty(
      "never cost the step its calls, whatever a read was asked with",
      fc.property(input, (asked) => {
        const kept = reread([
          toChatStepAppRead({
            appId: "app_1",
            input: asked,
            tool: "search_case_law",
          }),
        ]);
        expect(kept).toMatchObject({ calls, callsOmitted: 2 });
        const fits = JSON.stringify(asked).length <= LIMIT;
        expect(kept?.apps?.map((read) => read.input === null)).toEqual([!fits]);
      }),
    );
  });

  test("leave out only the entries that cannot be read", async () => {
    const good = { appId: "app_7", input: {}, tool: "search_case_law" };
    await assertProperty(
      "leave out only the entries that cannot be read",
      fc.property(fc.array(fc.jsonValue(), { maxLength: 5 }), (bad) => {
        const kept = reread([...bad, good]);
        expect(kept).toMatchObject({ calls, callsOmitted: 2 });
        expect(kept?.apps).toEqual([good]);
        for (const apps of bad) {
          expect(reread(apps)).toMatchObject({ calls, callsOmitted: 2 });
        }
      }),
    );
  });
});
