import type { Result } from "better-result";

import type { ApiError } from "@/state/api-request";
import type { ChatThreadHeading } from "@/state/chat-threads";

type NewestChats = Result<
  { readonly threads: readonly Pick<ChatThreadHeading, "id" | "title">[] },
  ApiError
>;

/**
 * The title of a chat begun here. The server names a chat after its first
 * message, so until its list knows the chat, and whenever the list cannot be
 * read, the title is the last one known.
 */
export const createChatTitle = ({
  fallback,
  readNewest,
  threadId,
}: {
  readonly fallback: string;
  /** The newest chats; one begun here is among them once it is sent. */
  readonly readNewest: () => Promise<NewestChats>;
  readonly threadId: string;
}) => {
  let known = fallback;
  return {
    known: async () => await Promise.resolve(known),
    read: async (): Promise<string> => {
      const newest = await readNewest();
      if (newest.isOk()) {
        const title = newest.value.threads.find(
          ({ id }) => id === threadId,
        )?.title;
        known = title === undefined || title.trim() === "" ? known : title;
      }
      return known;
    },
  };
};
