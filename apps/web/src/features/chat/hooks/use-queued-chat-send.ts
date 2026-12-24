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
  /**
   * Whether the page can take a message now, the send gate aside: where its
   * turns run is known, and nothing else holds its Send back. The page's
   * submit keeps a message until then, and a kept question has no composer to
   * go back to.
   */
  isPageReady: boolean;
  sendGate: Pick<ChatSendGate, "availability" | "ensureAvailable">;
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
 * typed message takes. The question is claimed only once the page is ready
 * and that check passes. Until then it stays queued, and goes when the page
 * becomes ready, when the check opens (a key was connected, a failed check
 * read again) or when it is asked again. One the page took and could not send
 * goes only when it is asked again, so no send here repeats itself.
 */
export const useQueuedChatSend = ({
  isPageReady,
  sendGate,
  submit,
  threadRef,
}: QueuedChatSendOptions): void => {
  // The thread by its parts: the ref itself is a new object every render.
  const { threadId } = threadRef;
  // By thread: a page goes from one to the next while a send still runs.
  const attempts = useRef(new Map<string, "running" | "kept">());
  const isReadyFor = useLatestCallback(
    (askedThreadId: string) => isPageReady && askedThreadId === threadId,
  );
  const sendQueued = useLatestCallback(async () => {
    if (
      attempts.current.has(threadId) ||
      !isReadyFor(threadId) ||
      !hasQueuedChatSend(threadRef)
    ) {
      return;
    }
    attempts.current.set(threadId, "running");
    await sendQueuedQuestion({
      canClaim: () => isReadyFor(threadId),
      onKept: () => {
        attempts.current.set(threadId, "kept");
      },
      sendGate,
      submit,
      threadRef,
    }).finally(() => {
      if (attempts.current.get(threadId) === "running") {
        attempts.current.delete(threadId);
      }
    });
  });
  const workspaceId =
    threadRef.scope === "workspace" ? threadRef.workspaceId : undefined;
  useExternalSyncEffect(() => {
    detached(sendQueued(), "chat.send-queued");
    return subscribeQueuedChatSend(
      workspaceId === undefined
        ? { scope: "global", threadId }
        : { scope: "workspace", threadId, workspaceId },
      () => {
        // While a send runs, this is its own question coming back.
        if (attempts.current.get(threadId) !== "running") {
          attempts.current.delete(threadId);
          detached(sendQueued(), "chat.send-queued");
        }
      },
    );
  }, [isPageReady, sendQueued, threadId, workspaceId]);
  const isGateOpen = sendGate.availability === "available";
  useExternalSyncEffect(() => {
    if (isGateOpen) {
      detached(sendQueued(), "chat.send-queued");
    }
  }, [isGateOpen, sendQueued]);
};

type SendQueuedQuestionOptions = Omit<QueuedChatSendOptions, "isPageReady"> & {
  /** Read after the gate answered: the page may hold its Send back by then, or
   *  show another chat, which `submit` would send this question into. */
  canClaim: () => boolean;
  /** The page took the question and did not send it; it is queued again. */
  onKept: () => void;
};

const sendQueuedQuestion = async ({
  canClaim,
  onKept,
  sendGate,
  submit,
  threadRef,
}: SendQueuedQuestionOptions): Promise<void> => {
  if (!(await sendGate.ensureAvailable()) || !canClaim()) {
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
  if (outcome.kind === "kept") {
    onKept();
  }
};
