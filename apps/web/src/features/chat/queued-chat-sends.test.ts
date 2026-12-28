import { describe, expect, test } from "bun:test";

import {
  claimQueuedChatSend,
  findQueuedChatSend,
  queueChatSend,
  queuedChatSendStatus,
  settleQueuedChatSend,
  subscribeQueuedChatSend,
} from "@/features/chat/queued-chat-sends";
import { createChatThreadId } from "@/lib/chat-thread-ref";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

const thread = (): ChatThreadRef => ({
  scope: "global",
  threadId: createChatThreadId(),
});

describe("queued chat sends", () => {
  test("a message being sent stays discoverable, so a second press joins its thread", () => {
    const ref = thread();
    queueChatSend(ref, "<p>Question</p>");
    expect(claimQueuedChatSend(ref)).toBe("<p>Question</p>");
    // Pressed again while the first send is still in flight.
    expect(findQueuedChatSend("<p>Question</p>")).toEqual(ref);
    queueChatSend(ref, "<p>Question</p>");
    expect(queuedChatSendStatus(ref)).toBe("sending");
    expect(claimQueuedChatSend(ref)).toBeNull();
    settleQueuedChatSend(ref, "sent");
    expect(findQueuedChatSend("<p>Question</p>")).toBeUndefined();
  });

  test("a refused message keeps its thread, and waits again only once it is asked again", () => {
    const ref = thread();
    queueChatSend(ref, "<p>Retry</p>");
    expect(claimQueuedChatSend(ref)).toBe("<p>Retry</p>");
    settleQueuedChatSend(ref, "refused");
    expect(queuedChatSendStatus(ref)).toBe("refused");
    expect(claimQueuedChatSend(ref)).toBeNull();

    expect(findQueuedChatSend("<p>Retry</p>")).toEqual(ref);
    queueChatSend(ref, "<p>Retry</p>");
    expect(claimQueuedChatSend(ref)).toBe("<p>Retry</p>");
    settleQueuedChatSend(ref, "sent");
    expect(queuedChatSendStatus(ref)).toBeUndefined();
  });

  test.each([{ outcome: "sent" }, { outcome: "refused" }] as const)(
    "a message asked while another is being sent waits until that one is $outcome",
    ({ outcome }) => {
      const ref = thread();
      queueChatSend(ref, "<p>First</p>");
      expect(claimQueuedChatSend(ref)).toBe("<p>First</p>");
      let told = 0;
      const unsubscribe = subscribeQueuedChatSend(ref, () => {
        told += 1;
      });
      queueChatSend(ref, "<p>Second</p>");
      expect(claimQueuedChatSend(ref)).toBeNull();
      expect(findQueuedChatSend("<p>First</p>")).toEqual(ref);
      expect(findQueuedChatSend("<p>Second</p>")).toEqual(ref);
      expect(told).toBe(0);

      settleQueuedChatSend(ref, outcome);
      expect(told).toBe(1);
      expect(claimQueuedChatSend(ref)).toBe("<p>Second</p>");
      settleQueuedChatSend(ref, "sent");
      expect(queuedChatSendStatus(ref)).toBeUndefined();
      unsubscribe();
    },
  );
});
