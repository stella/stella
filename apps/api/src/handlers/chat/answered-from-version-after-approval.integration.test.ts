/** The earlier version an answer went by, once its member approved a call. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { createShownVersionChats } from "@/api/tests/helpers/shown-version-chats";

// timeout: each test drives whole chat turns on a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
const { openChat } = createShownVersionChats(testState);

const { anonymized, rawOverride } = CHAT_SEND_MODE;

describe("the earlier version an answer went by, after an approval", () => {
  test.each([anonymized, rawOverride])(
    "%s: an answer that read it before the member's approval keeps it to its end",
    async (sendMode) => {
      const chat = await openChat("word");
      try {
        const asked = await chat.ask({
          edits: "none",
          onScreen: "earlier",
          sendMode,
          waitsForApproval: true,
        });
        expect(asked.answeredFromVersion).toBe(1);

        const { shown, stored } = await chat.approve(asked, sendMode);
        expect(stored.metadata).toMatchObject({
          answeredFromVersion: 1,
          turnOutcome: { type: "completed" },
        });
        // The open page keeps the line without a reload.
        expect(shown).toMatchObject({
          id: stored.id,
          metadata: { answeredFromVersion: 1 },
        });
      } finally {
        await chat.close();
      }
    },
  );
});
