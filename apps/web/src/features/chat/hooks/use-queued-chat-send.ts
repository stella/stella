import { useRef } from "react";

import { Result } from "better-result";

import {
  useExternalSyncEffect,
  useIsMounted,
  useLatestCallback,
} from "@stll/ui/effects";

import type {
  ChatDraftAttachment,
  ChatSendOutcome,
} from "@/components/chat-editor-provider";
import type { ChatSendGate } from "@/components/chat/chat-send-gate";
import { THREAD_MESSAGE } from "@/features/chat/chat-question-reply";
import type { ChatSendDestination } from "@/features/chat/chat-question-reply";
import {
  claimQueuedChatSend,
  queuedChatSendStatus,
  settleQueuedChatSend,
  subscribeQueuedChatSend,
} from "@/features/chat/queued-chat-sends";
import { getAnalytics } from "@/lib/analytics/provider";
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
 * is refused: it goes only when it is asked again.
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
  const inFlight = useRef(new Set<string>());
  const isMounted = useIsMounted();
  const isReadyFor = useLatestCallback(
    (askedThreadId: string) =>
      isMounted() && isPageReady && askedThreadId === threadId,
  );
  const sendQueued = useLatestCallback(async () => {
    if (
      inFlight.current.has(threadId) ||
      !isReadyFor(threadId) ||
      queuedChatSendStatus(threadRef) !== "queued"
    ) {
      return;
    }
    inFlight.current.add(threadId);
    await sendQueuedQuestion({
      canClaim: () => isReadyFor(threadId),
      sendGate,
      submit,
      threadRef,
    }).finally(() => {
      inFlight.current.delete(threadId);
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
        detached(sendQueued(), "chat.send-queued");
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
  /**
   * Read after the gate answered: by then the page may be gone, hold its Send
   * back, or show another chat, which `submit` would send this question into.
   */
  canClaim: () => boolean;
};

const sendQueuedQuestion = async ({
  canClaim,
  sendGate,
  submit,
  threadRef,
}: SendQueuedQuestionOptions): Promise<void> => {
  if (!(await sendGate.ensureAvailable()) || !canClaim()) {
    return;
  }
  const claimed = claimQueuedChatSend(threadRef);
  if (claimed === null) {
    return;
  }
  // A submit that breaks off refuses its question too: left as being sent, the
  // question would ignore every later ask.
  const outcome = await Result.tryPromise(
    async () =>
      await submit({
        destination: THREAD_MESSAGE,
        files: [],
        prompt: claimed.html,
      }),
  );
  if (Result.isError(outcome)) {
    settleQueuedChatSend(claimed, "refused");
    getAnalytics().captureError(outcome.error, {
      fingerprintKey: "useQueuedChatSend:failure",
      scope: { type: "handler", handlerId: "useQueuedChatSend:failure" },
    });
    return;
  }
  settleQueuedChatSend(
    claimed,
    outcome.value.kind === "sent" ? "sent" : "refused",
  );
};
