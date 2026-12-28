import type { ChatThreadAccess } from "@stll/api-contract/chat-thread-shares";

import type { ChatRead } from "@/features/chat/lib/held-chat-read.logic";
import { isPlaceholderThreadTitle } from "@/lib/chat-thread-title";
import { isMissingResourceError } from "@/lib/errors/route-resource";
import { queryViewError } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";

export const shouldFetchChatThreadTitle = ({
  groupedTitle,
  threadExists,
}: {
  groupedTitle: string | null | undefined;
  threadExists: boolean | undefined;
}): boolean => groupedTitle === null && threadExists === true;

/** What the crumb knows of its chat beside the title. */
export type ChatCrumbThread = {
  /** How the reader reaches the chat; unknown until a read says. */
  access: ChatThreadAccess | undefined;
  /** Whether a message was sent; one that only waits in the queue was not. */
  hasSentMessages: boolean;
  threadExists: boolean;
  usedAnonymization: boolean;
};

/** The thread as its read by id answers it: with its newest messages. */
type ChatCrumbThreadPage = Omit<ChatCrumbThread, "hasSentMessages"> & {
  messages: readonly unknown[];
};

type UnsettledView = Exclude<QueryView<unknown, Error>, { type: "items" }>;

type ChatCrumbReads = {
  /** The thread in the loaded list pages, or null when they miss it. */
  grouped: QueryView<(ChatCrumbThread & { title: string }) | null, Error>;
  /** The thread by id, read when the list misses it. */
  thread: QueryView<ChatCrumbThreadPage, Error>;
  /** The title by id, read when the list misses a persisted thread. */
  title: QueryView<string, Error>;
};

/** A first read or a refresh that found the chat missing or out of reach. */
const foundChatGone = (view: QueryView<unknown, Error>): boolean =>
  isMissingResourceError(queryViewError(view));

/** The thread the crumb stands for. */
export const chatCrumbThreadRead = ({
  grouped,
  thread,
}: Pick<ChatCrumbReads, "grouped" | "thread">): ChatRead<
  ChatCrumbThread,
  UnsettledView
> => {
  if (foundChatGone(grouped)) {
    return { type: "gone" };
  }
  if (grouped.type !== "items") {
    return { type: "waiting", view: grouped };
  }
  if (grouped.items !== null) {
    return settledThread(grouped.items);
  }
  if (foundChatGone(thread)) {
    return { type: "gone" };
  }
  return thread.type === "items"
    ? settledThread({
        ...thread.items,
        hasSentMessages: thread.items.messages.length > 0,
      })
    : { type: "waiting", view: thread };
};

// Only these facts: the read by id also carries the chat's messages.
const settledThread = ({
  access,
  hasSentMessages,
  threadExists,
  usedAnonymization,
}: ChatCrumbThread) => ({
  type: "settled" as const,
  value: { access, hasSentMessages, threadExists, usedAnonymization },
});

/**
 * The crumb's title, "" while the chat is untitled. A chat with no row yet
 * has no title to wait for.
 */
export const chatCrumbTitleRead = ({
  grouped,
  thread,
  title,
}: ChatCrumbReads): ChatRead<string, UnsettledView> => {
  const threadRead = chatCrumbThreadRead({ grouped, thread });
  if (threadRead.type !== "settled") {
    return threadRead;
  }
  if (grouped.type === "items" && grouped.items !== null) {
    return settledTitle(grouped.items.title);
  }
  if (threadRead.value.threadExists && foundChatGone(title)) {
    return { type: "gone" };
  }
  if (title.type === "items") {
    return settledTitle(title.items);
  }
  return threadRead.value.threadExists
    ? { type: "waiting", view: title }
    : { type: "settled", value: "" };
};

const settledTitle = (title: string) => ({
  type: "settled" as const,
  value: isPlaceholderThreadTitle(title) ? "" : title,
});

/**
 * The read the crumb reports beside its title: the first one it uses that
 * waits or failed, or null when all are in. One at a time, so the title keeps
 * the rest of a narrow bar.
 */
export const chatCrumbFeedbackView = ({
  grouped,
  thread,
  title,
}: ChatCrumbReads): QueryView<unknown, Error> | null => {
  if (grouped.type !== "items" || grouped.refetchError !== undefined) {
    return grouped;
  }
  if (grouped.items !== null) {
    return null;
  }
  if (thread.type !== "items" || thread.refetchError !== undefined) {
    return thread;
  }
  return thread.items.threadExists &&
    (title.type !== "items" || title.refetchError !== undefined)
    ? title
    : null;
};
