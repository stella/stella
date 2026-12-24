import { useRef } from "react";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import type {
  ChatDraftAttachment,
  ChatSendOutcome,
} from "@/components/chat-editor-provider";
import type { ChatSendGate } from "@/components/chat/chat-send-gate";
import { THREAD_MESSAGE } from "@/features/chat/chat-question-reply";
import type { ChatSendDestination } from "@/features/chat/chat-question-reply";
import {
  claimQueuedChatSend,
  hasQueuedChatSend,
  settleQueuedChatSend,
  subscribeQueuedChatSend,
} from "@/features/chat/queued-chat-sends";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";

type QueuedChatSendOptions = {
  sendGate: Pick<ChatSendGate, "ensureAvailable">;
  /** The composer's own submit, so a queued question takes its session. */
  submit: (message: {
    destination: ChatSendDestination;
    files: ChatDraftAttachment[];
    prompt: string;
  }) => Promise<ChatSendOutcome>;
  threadRef: ChatThreadRef;
};

/**
 * Sends the question a surface queued for this thread ("Ask in chat", an
 * explanation of a passage): once, through the same AI check and session a
 * typed message takes. The question is claimed only once that check passes:
 * while it fails (no key yet, or the check itself failed) the question stays
 * queued, and asking again retries here instead of losing it.
 */
export const useQueuedChatSend = ({
  sendGate,
  submit,
  threadRef,
}: QueuedChatSendOptions): void => {
  const inFlight = useRef(false);
  const sendQueued = useLatestCallback(async () => {
    if (inFlight.current || !hasQueuedChatSend(threadRef)) {
      return;
    }
    inFlight.current = true;
    await sendQueuedQuestion({
      sendGate,
      submit,
      threadRef,
    }).finally(() => {
      inFlight.current = false;
    });
  });
  // The thread by its parts: the ref itself is a new object every render.
  const { threadId } = threadRef;
  const workspaceId =
    threadRef.scope === "workspace" ? threadRef.workspaceId : undefined;
  useExternalSyncEffect(() => {
    detached(sendQueued(), "chat.send-queued");
    return subscribeQueuedChatSend(
      workspaceId === undefined
        ? { scope: "global", threadId }
        : { scope: "workspace", threadId, workspaceId },
      () => {
        detached(sendQueued(), "chat.send-queued");
      },
    );
  }, [sendQueued, threadId, workspaceId]);
};

const sendQueuedQuestion = async ({
  sendGate,
  submit,
  threadRef,
}: QueuedChatSendOptions): Promise<void> => {
  if (!(await sendGate.ensureAvailable())) {
    return;
  }
  const prompt = claimQueuedChatSend(threadRef);
  if (prompt === null) {
    return;
  }
  const outcome = await submit({
    destination: THREAD_MESSAGE,
    files: [],
    prompt,
  });
  // A question that was not sent waits again, so the next attempt sends it
  // instead of losing it.
  settleQueuedChatSend(
    threadRef,
    outcome.kind === "sent" ? "sent" : "not-sent",
  );
};
