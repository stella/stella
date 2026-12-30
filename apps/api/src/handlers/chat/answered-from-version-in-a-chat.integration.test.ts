/** The earlier version an answer went by, over several turns of one chat. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import {
  createShownVersionChats,
  DOCUMENT_REF,
} from "@/api/tests/helpers/shown-version-chats";

// timeout: each test drives whole chat turns on a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
const { openChat } = createShownVersionChats(testState);

const { anonymized, rawOverride } = CHAT_SEND_MODE;

describe("the earlier version an answer went by, in one chat", () => {
  test("an answer of the same chat on the current version carries none", async () => {
    const chat = await openChat("word");
    try {
      const send = { edits: "none", sendMode: rawOverride } as const;
      const first = await chat.ask({ ...send, onScreen: "earlier" });
      const second = await chat.ask({ ...send, onScreen: "current" });
      const named = await chat.ask({
        ...send,
        onScreen: "current",
        script: `
          const { versions } = await external_read_document({ document_id: "${DOCUMENT_REF}", include_versions: true });
          const { id } = versions.find((version) => version.versionNumber === 1);
          return await external_read_document({ document_id: "${DOCUMENT_REF}", version_id: id });
        `,
      });

      expect(first.answeredFromVersion).toBe(1);
      expect(second.answeredFromVersion).toBeUndefined();
      // Read by name, not as the version on screen: the answer says so itself.
      expect(named.read).toContain("Read as asked: version 1");
      expect(named.answeredFromVersion).toBeUndefined();
    } finally {
      await chat.close();
    }
  });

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
