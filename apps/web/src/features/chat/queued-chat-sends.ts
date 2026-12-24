import { create } from "zustand";

import { getChatThreadKey } from "@/lib/chat-thread-ref";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

/**
 * What a chat was asked to send. One message is sent at a time: another one
 * asked meanwhile is `next`, and waits until that one is settled.
 */
type QueuedChatSend = { threadRef: ChatThreadRef; html: string } & (
  | { status: "queued" }
  | { status: "sending"; next: string | null }
  /** Taken and not sent. Only asking again queues it. */
  | { status: "refused" }
);

/**
 * Messages a surface asked to send in a chat tab it is about to open. The tab
 * claims its message once, when it mounts, and sends it through its own send
 * path: the surface never sends past the chat's AI check or its session.
 *
 * In memory only: a queued send that outlived a reload would send a question
 * the reader no longer sees being asked.
 */
const useQueuedChatSendStore = create<{
  byThreadKey: Readonly<Record<string, QueuedChatSend>>;
}>(() => ({ byThreadKey: {} }));

const readEntry = (key: string): QueuedChatSend | undefined =>
  useQueuedChatSendStore.getState().byThreadKey[key];

const setEntry = (key: string, entry: QueuedChatSend): void => {
  useQueuedChatSendStore.setState((state) => ({
    byThreadKey: { ...state.byThreadKey, [key]: entry },
  }));
};

/**
 * Ask for `html` in the chat thread `threadRef`, a refused message included.
 * It takes the place of one that waits. Beside one being sent it waits for
 * that one, and pressing again for the very message being sent must not send
 * it twice.
 */
export const queueChatSend = (threadRef: ChatThreadRef, html: string): void => {
  const key = getChatThreadKey(threadRef);
  const current = readEntry(key);
  if (current?.status !== "sending") {
    setEntry(key, { status: "queued", threadRef, html });
    return;
  }
  if (current.html !== html) {
    setEntry(key, { ...current, next: html });
  }
};

/**
 * The thread already holding this exact message, waiting, being sent or
 * refused. A second press joins that thread instead of asking twice.
 */
export const findQueuedChatSend = (html: string): ChatThreadRef | undefined =>
  Object.values(useQueuedChatSendStore.getState().byThreadKey).find(
    (entry) =>
      entry.html === html ||
      (entry.status === "sending" && entry.next === html),
  )?.threadRef;

/**
 * Call `listener` whenever the thread has a message to claim: one was asked,
 * or the one it waited for is settled. A refusal is neither, so two composers
 * on one thread cannot pass a refused message back and forth. Returns the
 * unsubscribe.
 */
export const subscribeQueuedChatSend = (
  threadRef: ChatThreadRef,
  listener: () => void,
): (() => void) => {
  const key = getChatThreadKey(threadRef);
  return useQueuedChatSendStore.subscribe((state, previous) => {
    const entry = state.byThreadKey[key];
    if (entry?.status === "queued" && entry !== previous.byThreadKey[key]) {
      listener();
    }
  });
};

/** Where the thread's message stands; undefined when it holds none. */
export const queuedChatSendStatus = (
  threadRef: ChatThreadRef,
): QueuedChatSend["status"] | undefined =>
  readEntry(getChatThreadKey(threadRef))?.status;

/**
 * Take the thread's waiting message for sending; null when none waits, or
 * while another one is being sent. The message stays discoverable until
 * `settleQueuedChatSend` reports the send.
 */
export const claimQueuedChatSend = (
  threadRef: ChatThreadRef,
): string | null => {
  const key = getChatThreadKey(threadRef);
  const entry = readEntry(key);
  if (entry?.status !== "queued") {
    return null;
  }
  setEntry(key, {
    status: "sending",
    threadRef: entry.threadRef,
    html: entry.html,
    next: null,
  });
  return entry.html;
};

/**
 * Finish a claimed send. The message asked meanwhile takes its place, whatever
 * became of it; without one, a sent message leaves and a refused one stays for
 * the next ask.
 */
export const settleQueuedChatSend = (
  threadRef: ChatThreadRef,
  outcome: "sent" | "refused",
): void => {
  const key = getChatThreadKey(threadRef);
  const entry = readEntry(key);
  if (entry?.status !== "sending") {
    return;
  }
  if (entry.next !== null) {
    setEntry(key, {
      status: "queued",
      threadRef: entry.threadRef,
      html: entry.next,
    });
    return;
  }
  if (outcome === "sent") {
    useQueuedChatSendStore.setState((state) => {
      const { [key]: _sent, ...byThreadKey } = state.byThreadKey;
      return { byThreadKey };
    });
    return;
  }
  setEntry(key, {
    status: "refused",
    threadRef: entry.threadRef,
    html: entry.html,
  });
};
