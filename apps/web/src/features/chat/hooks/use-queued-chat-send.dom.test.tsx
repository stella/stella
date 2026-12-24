import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { OPEN_CHAT_SEND_GATE } from "@/__fixtures__/chat-send-gate";
import { ClientOperationError } from "@/lib/errors/client";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { useQueuedChatSend } =
  await import("@/features/chat/hooks/use-queued-chat-send");
const { queueChatSend, queuedChatSendStatus } =
  await import("@/features/chat/queued-chat-sends");
const { createChatThreadId } = await import("@/lib/chat-thread-ref");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a question whose send broke off can be asked again", async () => {
  const threadRef = {
    scope: "global",
    threadId: createChatThreadId(),
  } as const;
  const sent: string[] = [];
  renderHook(() =>
    useQueuedChatSend({
      isPageReady: true,
      sendGate: OPEN_CHAT_SEND_GATE,
      submit: async ({ prompt }) => {
        sent.push(prompt);
        if (sent.length === 1) {
          throw new ClientOperationError({
            action: "send-question",
            message: "The send broke off",
          });
        }
        return await Promise.resolve({ kind: "sent" });
      },
      threadRef,
    }),
  );
  const ask = async () => {
    await act(async () => {
      queueChatSend(threadRef, "<p>Question</p>");
    });
  };

  await ask();
  expect(sent).toHaveLength(1);
  expect(queuedChatSendStatus(threadRef)).toBe("refused");

  await ask();
  expect(sent).toHaveLength(2);
  expect(queuedChatSendStatus(threadRef)).toBeUndefined();
});
