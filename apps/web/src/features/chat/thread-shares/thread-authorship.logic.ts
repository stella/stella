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

/** Who wrote the older pages loaded after a thread's newest page. */
export type OlderPageAuthors = Extract<
  ChatThreadAuthorship,
  { type: "shared" }
>["authors"];

/**
 * A thread's authorship with its loaded older pages' authors added: the
 * thread read names only its newest page, and each older page names its own.
 * A private thread stays private.
 */
export const withOlderAuthors = (
  authorship: ChatThreadAuthorship,
  older: OlderPageAuthors,
): ChatThreadAuthorship =>
  authorship.type === "shared" && older.length > 0
    ? { ...authorship, authors: [...older, ...authorship.authors] }
    : authorship;
