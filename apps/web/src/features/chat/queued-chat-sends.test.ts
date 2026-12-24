import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  claimQueuedChatSend,
  findQueuedChatSend,
  queueChatSend,
  queuedChatSendStatus,
  settleQueuedChatSend,
} from "@/features/chat/queued-chat-sends";
import { createChatThreadId } from "@/lib/chat-thread-ref";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

const thread = (): ChatThreadRef => ({
  scope: "global",
  threadId: createChatThreadId(),
});

const claim = (ref: ChatThreadRef) =>
  claimQueuedChatSend(ref) ?? panic("Expected a waiting message");

describe("queued chat sends", () => {
  test("a message being sent stays discoverable, so a second press joins its thread", () => {
    const ref = thread();
    queueChatSend(ref, "<p>Question</p>");
    const claimed = claim(ref);
    expect(claimed.html).toBe("<p>Question</p>");
    // Pressed again while the first send is still in flight.
    expect(findQueuedChatSend("<p>Question</p>")).toEqual(ref);
    queueChatSend(ref, "<p>Question</p>");
    expect(queuedChatSendStatus(ref)).toBe("sending");
    expect(claimQueuedChatSend(ref)).toBeNull();
    settleQueuedChatSend(claimed, "sent");
    expect(findQueuedChatSend("<p>Question</p>")).toBeUndefined();
  });

  test("a refused message keeps its thread, and waits again only once it is asked again", () => {
    const ref = thread();
    queueChatSend(ref, "<p>Retry</p>");
    settleQueuedChatSend(claim(ref), "refused");
    expect(queuedChatSendStatus(ref)).toBe("refused");
    expect(claimQueuedChatSend(ref)).toBeNull();

    expect(findQueuedChatSend("<p>Retry</p>")).toEqual(ref);
    queueChatSend(ref, "<p>Retry</p>");
    settleQueuedChatSend(claim(ref), "sent");
    expect(queuedChatSendStatus(ref)).toBeUndefined();
  });

  test("a send settles its own message, not the one asked after it", () => {
    const ref = thread();
    queueChatSend(ref, "<p>First</p>");
    const first = claim(ref);
    queueChatSend(ref, "<p>Second</p>");
    const second = claim(ref);

    settleQueuedChatSend(first, "sent");
    expect(queuedChatSendStatus(ref)).toBe("sending");
    settleQueuedChatSend(second, "refused");
    expect(findQueuedChatSend("<p>Second</p>")).toEqual(ref);
  });
});
