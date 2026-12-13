import type { ChatThreadAccess } from "@stll/api-contract/chat-thread-shares";

import type { HoldableRead } from "@/hooks/use-held-read";
import { isPlaceholderThreadTitle } from "@/lib/chat-thread-title";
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
  threadExists: boolean;
  usedAnonymization: boolean;
};

type UnsettledView = Exclude<QueryView<unknown, Error>, { type: "items" }>;

type ChatCrumbReads = {
  /** The thread in the loaded list pages, or null when they miss it. */
  grouped: QueryView<(ChatCrumbThread & { title: string }) | null, Error>;
  /** The thread by id, read when the list misses it. */
  thread: QueryView<ChatCrumbThread, Error>;
  /** The title by id, read when the list misses a persisted thread. */
  title: QueryView<string, Error>;
};

/** The thread the crumb stands for, or the read it waits for. */
export const chatCrumbThreadRead = ({
  grouped,
  thread,
}: Pick<ChatCrumbReads, "grouped" | "thread">): HoldableRead<
  ChatCrumbThread,
  UnsettledView
> => {
  if (grouped.type !== "items") {
    return { type: "waiting", view: grouped };
  }
  if (grouped.items !== null) {
    return { type: "settled", value: grouped.items };
  }
  return thread.type === "items"
    ? { type: "settled", value: thread.items }
    : { type: "waiting", view: thread };
};

/**
 * The crumb's title ("" while the chat is untitled), or the read it waits
 * for. A chat with no row yet has no title to wait for.
 */
export const chatCrumbTitleRead = ({
  grouped,
  thread,
  title,
}: ChatCrumbReads): HoldableRead<string, UnsettledView> => {
  if (grouped.type !== "items") {
    return { type: "waiting", view: grouped };
  }
  if (grouped.items !== null) {
    return settledTitle(grouped.items.title);
  }
  if (thread.type !== "items") {
    return { type: "waiting", view: thread };
  }
  if (title.type === "items") {
    return settledTitle(title.items);
  }
  return thread.items.threadExists
    ? { type: "waiting", view: title }
    : { type: "settled", value: "" };
};

const settledTitle = (title: string) => ({
  type: "settled" as const,
  value: isPlaceholderThreadTitle(title) ? "" : title,
});
