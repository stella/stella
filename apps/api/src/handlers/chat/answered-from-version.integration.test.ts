/** Which answers are stored as having gone by an earlier version. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_EDIT_APPLY_MODE } from "@stll/api-contract";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { createShownVersionChats } from "@/api/tests/helpers/shown-version-chats";

// timeout: each test drives a whole chat turn on a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
const { askAbout } = createShownVersionChats(testState);

const { anonymized, rawOverride } = CHAT_SEND_MODE;
const READS_NOTHING = "return 1;";

describe("the earlier version an answer went by", () => {
  test.each([
    {
      went: "the text it read",
      script: undefined,
      edits: "none",
      format: "word",
      sendMode: anonymized,
      version: 1,
    },
    {
      went: "nothing of the document",
      script: READS_NOTHING,
      edits: "none",
      format: "word",
      sendMode: rawOverride,
      version: undefined,
    },
    {
      went: "the text of the open editor",
      script: READS_NOTHING,
      edits: CHAT_EDIT_APPLY_MODE.manual,
      format: "word",
      sendMode: rawOverride,
      version: 1,
    },
    {
      went: "the attached file",
      script: READS_NOTHING,
      edits: "none",
      format: "pdf",
      sendMode: rawOverride,
      version: 1,
    },
    {
      went: "no file, as an anonymized message attaches none",
      script: READS_NOTHING,
      edits: "none",
      format: "pdf",
      sendMode: anonymized,
      version: undefined,
    },
  ] as const)(
    "$went: $version, live and stored",
    async ({ version, went: _went, ...send }) => {
      const { answeredFromVersion, streamed } = await askAbout({
        ...send,
        onScreen: "earlier",
      });

      expect(answeredFromVersion).toBe(version);
      expect(streamed.includes('"answeredFromVersion":1')).toBe(
        version !== undefined,
      );
    },
  );
});
