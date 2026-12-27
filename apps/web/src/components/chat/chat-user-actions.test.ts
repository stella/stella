import { describe, expect, test } from "bun:test";

import { CHAT_ANSWER_AGAIN_ERROR_CODE } from "@stll/api-contract";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import {
  canForkAssistantMessage,
  canRetryAssistantMessage,
  canRetryChatRequest,
  isChatTurnGenerating,
} from "@/components/chat/chat-user-actions";
import type { UnnamedChatSessionHandler } from "@/components/chat/chat-user-actions";
import { APIError } from "@/lib/errors/api";

const message = (
  id: string,
  role: "assistant" | "user",
): PersistedChatMessage => ({
  id,
  parts: [],
  role,
});

describe("chat user actions", () => {
  test("names every session handler a control calls", () => {
    // A session handler no action names fails to compile here.
    const unnamed: [UnnamedChatSessionHandler] extends [never]
      ? []
      : [UnnamedChatSessionHandler] = [];
    expect(unnamed).toEqual([]);
  });
});

describe("resend after a failed request", () => {
  test.each(Object.values(CHAT_ANSWER_AGAIN_ERROR_CODE))(
    "is not offered for a new answer refused with %s",
    (code) => {
      expect(
        canRetryChatRequest(
          new APIError({ code, message: "Refused", status: 409 }),
        ),
      ).toBe(false);
    },
  );
});

describe("assistant message actions", () => {
  const messages = [
    message("u1", "user"),
    message("a1", "assistant"),
    message("u2", "user"),
    message("a2", "assistant"),
  ];

  test("offer retry on the latest answer only, once no turn runs", () => {
    expect(
      ["a1", "a2"].flatMap((messageId) =>
        [false, true].map((isGenerating) =>
          canRetryAssistantMessage({
            error: undefined,
            isGenerating,
            messageId,
            messages,
          }),
        ),
      ),
    ).toEqual([false, false, true, false]);
  });

  test("hold retry back while the answer waits on the user", () => {
    const pendingApproval = {
      approval: { id: engineApprovalId("call-1"), needsApproval: true },
      arguments: "{}",
      id: "call-1",
      input: {},
      name: "save_document",
      state: "approval-requested",
      type: "tool-call",
    } satisfies PersistedChatMessage["parts"][number];
    const canRetry = (parts: PersistedChatMessage["parts"]) =>
      canRetryAssistantMessage({
        error: undefined,
        isGenerating: false,
        messageId: "a1",
        messages: [
          message("u1", "user"),
          { ...message("a1", "assistant"), parts },
        ],
      });

    expect(canRetry([])).toBe(true);
    expect(canRetry([pendingApproval])).toBe(false);
  });

  test("offer a fork on every answer but a running latest one", () => {
    expect(
      ["a1", "a2"].flatMap((messageId) =>
        [false, true].map((isGenerating) =>
          canForkAssistantMessage({ isGenerating, messageId, messages }),
        ),
      ),
    ).toEqual([true, true, true, false]);
  });
});

describe("a running turn", () => {
  test.each([
    ["idle", false],
    ["pending", true],
    ["failed", false],
  ] as const)(
    "a stop in state %s sets generating to %s",
    (stopStatus, generating) => {
      const idle = {
        hasError: false,
        messages: [message("u1", "user"), message("a1", "assistant")],
        requestActive: false,
        sessionGenerating: false,
      };
      // Until the stop settles the server refuses a new message, so the
      // composer queues it instead of sending it.
      expect(isChatTurnGenerating({ ...idle, stopStatus })).toBe(generating);
    },
  );
});
