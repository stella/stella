import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import type {
  ChatThreadAuthorship,
  ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

import { member, user as authUser } from "@/api/db/auth-schema";
import { chatMessages } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { ChatMessagePage } from "@/api/handlers/chat/message-page";
import {
  editMarkOf,
  latestEditColumn,
  latestRewriteColumn,
  latestRewriteOf,
  rewriteMarkOf,
} from "@/api/handlers/chat/thread-shares/rewrites";
import type { SafeId } from "@/api/lib/branded-types";
import {
  chatThreadPersonOf,
  readChatThreadPersonsOnTx,
} from "@/api/lib/chat/thread-person";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

type ReadChatThreadAuthorshipOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  ownerUserId: SafeId<"user">;
  /** The page's messages, in page order. */
  messageIds: readonly SafeId<"chatMessage">[];
};

type Identity = { id: string; name: string; image: string | null };

/**
 * Who wrote a page that members beside the owner may have written: its owner and each message's author
 * (an answer's author is who asked), resolved through membership of the
 * thread's organization. One statement bounded by the page reads the authors
 * with their identities and each message's latest edit and latest rewrite,
 * and a second the owner and the editors who rewrote the page, only those who
 * wrote none of it.
 */
export const readChatThreadAuthorshipOnTx = async ({
  tx,
  organizationId,
  threadId,
  ownerUserId,
  messageIds,
}: ReadChatThreadAuthorshipOptions): Promise<ChatThreadAuthorship> => {
  const memberOf = and(
    eq(member.userId, authUser.id),
    eq(member.organizationId, organizationId),
  );
  const written =
    messageIds.length === 0
      ? []
      : await tx
          .select({
            messageId: chatMessages.id,
            authorId: chatMessages.userId,
            id: authUser.id,
            name: authUser.name,
            image: authUser.image,
            memberId: member.id,
            edit: latestEditColumn(threadId),
            rewrite: latestRewriteColumn(threadId),
          })
          .from(chatMessages)
          .leftJoin(authUser, eq(authUser.id, chatMessages.userId))
          .leftJoin(member, memberOf)
          .where(
            and(
              eq(chatMessages.threadId, threadId),
              inArray(chatMessages.id, [...messageIds]),
            ),
          )
          .limit(messageIds.length);
  const identities = new Map<string, Identity>();
  for (const row of written) {
    // A user row without a membership is a person who left the organization.
    if (row.id !== null && row.name !== null && row.memberId !== null) {
      identities.set(row.id, { id: row.id, name: row.name, image: row.image });
    }
  }
  const rewriteOf = new Map(
    written.map((row) => [row.messageId, latestRewriteOf(row.rewrite)]),
  );
  const editOf = new Map(
    written.map((row) => [row.messageId, latestRewriteOf(row.edit)]),
  );
  // The owner and editors this page names who wrote none of it: one more
  // statement, only when there are any.
  const writtenBy = new Set(written.map((row) => row.authorId));
  const unread = [
    ownerUserId,
    ...[...rewriteOf.values(), ...editOf.values()]
      .map((rewrite) => rewrite?.editorId)
      .filter(
        (editorId): editorId is SafeId<"user"> =>
          editorId !== null && editorId !== undefined,
      ),
  ].filter((id) => !writtenBy.has(id));
  const lookedUp =
    unread.length === 0
      ? undefined
      : await readChatThreadPersonsOnTx({
          organizationId,
          tx,
          userIds: unread,
        });
  const personOf = (id: SafeId<"user">): ChatThreadPerson => {
    const found = identities.get(id) ?? null;
    return found !== null || writtenBy.has(id) || lookedUp === undefined
      ? chatThreadPersonOf(id, found)
      : lookedUp(id);
  };
  const authorOf = new Map(
    written.map((row) => [row.messageId, brandPersistedUserId(row.authorId)]),
  );
  return {
    type: "members",
    owner: personOf(ownerUserId),
    authors: messageIds.flatMap((messageId) => {
      const authorId = authorOf.get(messageId);
      if (authorId === undefined) {
        return [];
      }
      const edit = editOf.get(messageId) ?? null;
      const rewrite = rewriteOf.get(messageId) ?? null;
      return [
        {
          messageId,
          author: personOf(authorId),
          edit: edit === null ? null : editMarkOf(edit, personOf),
          rewrite: rewrite === null ? null : rewriteMarkOf(rewrite, personOf),
        },
      ];
    }),
  };
};

type ReadPageAuthorshipOptions = Omit<
  ReadChatThreadAuthorshipOptions,
  "messageIds"
> & { page: Pick<ChatMessagePage, "messages" | "writers"> };

/**
 * Who wrote `page`, decided by the page's own snapshot: a thread first shared
 * after it was found may hold a co-worker's message on it, and one shared no
 * more still does. A page of the owner's alone names no one and costs no
 * lookup.
 */
export const readPageAuthorshipOnTx = async ({
  page: { messages, writers },
  ...thread
}: ReadPageAuthorshipOptions): Promise<ChatThreadAuthorship> => {
  switch (writers) {
    case "owner":
      return { type: "owner" };
    case "members":
      return await readChatThreadAuthorshipOnTx({
        ...thread,
        messageIds: messages.map(({ id }) => id),
      });
    default:
      writers satisfies never;
      return panic("Unhandled chat page writers");
  }
};
