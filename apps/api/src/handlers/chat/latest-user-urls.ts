import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { isChatPastedTextPart } from "@stll/api-contract/chat";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { chatMessages } from "@/api/db/schema";
import { isChatTextPart } from "@/api/handlers/chat/chat-message-parts";
import { markdownLinkHrefs } from "@/api/handlers/chat/markdown-link-hrefs";
import type { MessagePersistencePlan } from "@/api/handlers/chat/persist-message";
import {
  latestEditColumn,
  latestRewriteOf,
} from "@/api/handlers/chat/thread-shares/rewrites";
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

/**
 * Who wrote the text a stored message of the thread shows: whoever edited it
 * last, else its author. Null when the thread holds no such message, or the
 * last editor's account is gone.
 */
type ReadTextWriter = (
  messageId: SafeId<"chatMessage">,
) => Promise<Result<string | null, SafeDbError>>;

type UrlsOfSendersLatestMessageOptions = {
  /** The thread's history with this send's message, oldest first. */
  messages: readonly UrlSourceMessage[];
  /** What this send writes; a new message is written by the sender. */
  persistencePlan: SendWrite;
  senderUserId: string;
  readWriter: ReadTextWriter;
};

/**
 * The web addresses in the thread's latest user message, when the user this
 * turn runs for wrote its text. In a shared thread that message may be
 * another member's, or carry another member's edit, and its links are then
 * not this user's request. Read from history, like the message's source
 * scopes, so a turn continuing after an approval keeps them.
 */
export const urlsOfSendersLatestMessage = async ({
  messages,
  persistencePlan,
  senderUserId,
  readWriter,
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
  const writer = await readWriter(latest.id);
  if (Result.isError(writer)) {
    return Result.err(writer.error);
  }
  return Result.ok(writer.value === senderUserId ? urlsOfMessage(latest) : []);
};

/**
 * Reads who wrote the text a stored message of the thread shows. An edit
 * keeps the message's author, so the latest edit kept for the message names
 * who wrote what it shows now; a thread that keeps no edits was only ever
 * rewritten by its owner, who wrote all of it.
 */
export const chatMessageTextWriterReader =
  ({
    safeDb,
    threadId,
  }: {
    safeDb: SafeDb;
    threadId: SafeId<"chatThread">;
  }): ReadTextWriter =>
  async (messageId) =>
    (
      await safeDb((tx) =>
        tx
          .select({
            authorId: chatMessages.userId,
            edit: latestEditColumn(threadId),
          })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.id, messageId),
              eq(chatMessages.threadId, threadId),
            ),
          )
          .limit(1),
      )
    ).map((rows) => {
      const row = rows.at(0);
      if (row === undefined) {
        return null;
      }
      const edit = latestRewriteOf(row.edit);
      return edit === null ? row.authorId : edit.editorId;
    });
