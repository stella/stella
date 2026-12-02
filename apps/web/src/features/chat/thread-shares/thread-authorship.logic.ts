import { panic } from "better-result";

import type {
  ChatThreadAuthorship,
  ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

/** Who wrote one message of the page, or null where the page names no one. */
export type MessageAuthorOf = (messageId: string) => ChatThreadPerson | null;

/**
 * Each message's author in a shared thread; nobody in a private one, which
 * renders as it always has. Every saved message has an author, so the page
 * names each one it holds; a message it does not hold yet (a turn still
 * streaming in) names no one until the next read of the page names it.
 */
export const messageAuthors = (
  authorship: ChatThreadAuthorship,
): MessageAuthorOf => {
  switch (authorship.type) {
    case "private":
      return () => null;
    case "shared": {
      const byMessage = new Map(
        authorship.authors.map(({ messageId, author }) => [messageId, author]),
      );
      return (messageId) => byMessage.get(messageId) ?? null;
    }
    default:
      authorship satisfies never;
      return panic("Unhandled chat thread authorship");
  }
};
