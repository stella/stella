import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { isChatPastedTextPart } from "@stll/api-contract/chat";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { chatMessages } from "@/api/db/schema";
import { isChatTextPart } from "@/api/handlers/chat/chat-message-parts";
import { markdownLinkHrefs } from "@/api/handlers/chat/markdown-link-hrefs";
import type { MessagePersistencePlan } from "@/api/handlers/chat/persist-message";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";
import type { SafeId } from "@/api/lib/branded-types";

const WEB_PROTOCOLS: ReadonlySet<string> = new Set(["https:", "http:"]);

type UrlSourceMessage = Pick<PersistableChatMessage, "id" | "parts" | "role">;

/** The part of a `MessagePersistencePlan` that says whether a message is new. */
type SendWrite =
  | { type: "insert"; message: Pick<UrlSourceMessage, "id"> }
  | { type: Exclude<MessagePersistencePlan["type"], "insert"> };

/**
 * The web addresses written in a message: its links and bare URLs, as the
 * renderer reads them, in order and deduplicated. Pasted text is a document
 * the user shared, not an address they asked for, so its links are not read.
 */
export const urlsOfMessage = (
  message: Pick<UrlSourceMessage, "parts">,
): string[] => {
  const urls = new Set<string>();
  for (const part of message.parts) {
    if (isChatPastedTextPart(part) || !isChatTextPart(part)) {
      continue;
    }
    for (const href of markdownLinkHrefs(part.content)) {
      const url = URL.parse(href);
      if (url !== null && WEB_PROTOCOLS.has(url.protocol)) {
        urls.add(url.href);
      }
    }
  }
  return [...urls];
};

/** The stored author of one message of the thread, or null when it has none. */
type ReadMessageAuthor = (
  messageId: SafeId<"chatMessage">,
) => Promise<Result<string | null, SafeDbError>>;

type UrlsOfSendersLatestMessageOptions = {
  /** The thread's history with this send's message, oldest first. */
  messages: readonly UrlSourceMessage[];
  /** What this send writes; a new message is written by the sender. */
  persistencePlan: SendWrite;
  senderUserId: string;
  readAuthor: ReadMessageAuthor;
};

/**
 * The web addresses in the thread's latest user message, when the user this
 * turn runs for wrote it. In a shared thread that message may be another
 * member's, and its links are not this user's request. Read from history,
 * like the message's source scopes, so a turn continuing after an approval
 * keeps them.
 */
export const urlsOfSendersLatestMessage = async ({
  messages,
  persistencePlan,
  senderUserId,
  readAuthor,
}: UrlsOfSendersLatestMessageOptions): Promise<
  Result<string[], SafeDbError>
> => {
  const latest = messages.findLast((message) => message.role === "user");
  if (latest === undefined) {
    return Result.ok([]);
  }
  if (
    persistencePlan.type === "insert" &&
    persistencePlan.message.id === latest.id
  ) {
    return Result.ok(urlsOfMessage(latest));
  }
  const author = await readAuthor(latest.id);
  if (Result.isError(author)) {
    return Result.err(author.error);
  }
  return Result.ok(author.value === senderUserId ? urlsOfMessage(latest) : []);
};

/** Reads who wrote a stored message of the thread. */
export const chatMessageAuthorReader =
  ({
    safeDb,
    threadId,
  }: {
    safeDb: SafeDb;
    threadId: SafeId<"chatThread">;
  }): ReadMessageAuthor =>
  async (messageId) =>
    (
      await safeDb((tx) =>
        tx
          .select({ userId: chatMessages.userId })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.id, messageId),
              eq(chatMessages.threadId, threadId),
            ),
          )
          .limit(1),
      )
    ).map((rows) => rows.at(0)?.userId ?? null);
