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
  /** What the composer does with a submit that breaks off: the member hears
   *  of a question that way too. */
  onSubmitError: (error: unknown) => void;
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
 * read again) or when it is asked again. One asked while another is being sent
 * goes after it. One the page took and could not send is refused: it goes only
 * when it is asked again.
 */
export const useQueuedChatSend = ({
  isPageReady,
  onSubmitError,
  sendGate,
  submit,
  threadRef,
}: QueuedChatSendOptions): void => {
  // The thread by its parts: the ref itself is a new object every render.
  const { threadId } = threadRef;
  const isMounted = useIsMounted();
  const isReadyFor = useLatestCallback(
    (askedThreadId: string) =>
      isMounted() && isPageReady && askedThreadId === threadId,
  );
  const sendQueued = useLatestCallback(async () => {
    if (!isReadyFor(threadId) || queuedChatSendStatus(threadRef) !== "queued") {
      return;
    }
    // The page is read again after the check: by then it may be gone, hold its
    // Send back, or show another chat, which `submit` would send this question
    // into. Checks may run side by side; the claim gives the question to one.
    if (!(await sendGate.ensureAvailable()) || !isReadyFor(threadId)) {
      return;
    }
    const prompt = claimQueuedChatSend(threadRef);
    if (prompt === null) {
      return;
    }
    const outcome = await Result.tryPromise({
      try: async () =>
        await submit({ destination: THREAD_MESSAGE, files: [], prompt }),
      catch: (error) => error,
    });
    if (Result.isError(outcome)) {
      settleQueuedChatSend(threadRef, "refused");
      onSubmitError(outcome.error);
      return;
    }
    settleQueuedChatSend(
      threadRef,
      outcome.value.kind === "sent" ? "sent" : "refused",
    );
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
