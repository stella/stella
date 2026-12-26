import type { ChatThreadId } from "@/lib/chat-thread-ref";

/** Takes the value of a `CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT`. */
type DocumentCallListener = (value: unknown) => void;

type Hearing = { threadId: ChatThreadId; listener: DocumentCallListener };

/** The pages hearing calls now; each leaves when it closes. */
let hearings: readonly Hearing[] = [];

/**
 * Hears the document calls of a thread's runs while a page shows the thread
 * beside a document. Several surfaces may show one thread at once, and only a
 * document's own page can say whether it shows the call's document, so each of
 * them hears every call.
 */
export const listenToRunDocumentCalls = (
  threadId: ChatThreadId,
  listener: DocumentCallListener,
): (() => void) => {
  const hearing: Hearing = { threadId, listener };
  hearings = [...hearings, hearing];
  return () => {
    hearings = hearings.filter((other) => other !== hearing);
  };
};

/** Runs at once: a background tab holds back timers, frames and renders. */
export const announceRunDocumentCall = (
  threadId: ChatThreadId,
  value: unknown,
): void => {
  for (const hearing of hearings) {
    if (hearing.threadId === threadId) {
      hearing.listener(value);
    }
  }
};
