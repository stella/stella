import type { ChatThreadId } from "@/lib/chat-thread-ref";

/** Takes the value of a `CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT`. */
type DocumentCallListener = (value: unknown) => void;

const listeners = new Map<ChatThreadId, Set<DocumentCallListener>>();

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
  const heard = listeners.get(threadId) ?? new Set();
  heard.add(listener);
  listeners.set(threadId, heard);
  return () => {
    heard.delete(listener);
    if (heard.size === 0 && listeners.get(threadId) === heard) {
      listeners.delete(threadId);
    }
  };
};

/** Runs at once: a background tab holds back timers, frames and renders. */
export const announceRunDocumentCall = (
  threadId: ChatThreadId,
  value: unknown,
): void => {
  for (const listener of listeners.get(threadId) ?? []) {
    listener(value);
  }
};
