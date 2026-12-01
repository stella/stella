import { panic } from "better-result";

import type {
  ChatThreadAuthorship,
  ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

/** Who wrote one message of the page, or null where the page names no one. */
export type MessageAuthorOf = (messageId: string) => ChatThreadPerson | null;

/**
 * Each message's author in a shared thread; nobody in a private one, which
 * renders as it always has. Only its owner sends in a shared thread for now,
 * so a message the page does not name yet (a turn streaming in, a page read
 * before the turn) is the owner's: the owner wrote it, or asked for it.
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
      return (messageId) => byMessage.get(messageId) ?? authorship.owner;
    }
    default:
      authorship satisfies never;
      return panic("Unhandled chat thread authorship");
  }
};
