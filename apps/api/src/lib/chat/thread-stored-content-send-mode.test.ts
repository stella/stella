import { describe, expect, test } from "bun:test";

import {
  THREAD_STORED_CONTENT_SEND_MODE,
  threadStoredContentSendModeOf,
} from "@/api/lib/chat/thread-stored-content-send-mode";

/** One target the contract reads, and one of a harness it no longer knows. */
const TARGETS = [
  { kind: "local", harness: "codex", model: null },
  { kind: "local", harness: "opencode" },
] as const;

describe("how a request built from a stored chat may be sent", () => {
  test("a chat in the cloud goes to any model", () => {
    expect(
      threadStoredContentSendModeOf({
        usedAnonymization: false,
        chatLocalRunTarget: null,
      }),
    ).toBe(THREAD_STORED_CONTENT_SEND_MODE.raw);
  });

  test("a chat on the member's computer goes to that computer, whatever target is stored", () => {
    for (const chatLocalRunTarget of TARGETS) {
      expect(
        threadStoredContentSendModeOf({
          usedAnonymization: false,
          chatLocalRunTarget,
        }),
      ).toBe(THREAD_STORED_CONTENT_SEND_MODE.memberComputer);
    }
  });

  test("an anonymized chat and a missing one go nowhere, on a computer or not", () => {
    for (const chatLocalRunTarget of [null, ...TARGETS]) {
      expect(
        threadStoredContentSendModeOf({
          usedAnonymization: true,
          chatLocalRunTarget,
        }),
      ).toBe(THREAD_STORED_CONTENT_SEND_MODE.anonymized);
    }
    expect(threadStoredContentSendModeOf(undefined)).toBe(
      THREAD_STORED_CONTENT_SEND_MODE.anonymized,
    );
  });
});
