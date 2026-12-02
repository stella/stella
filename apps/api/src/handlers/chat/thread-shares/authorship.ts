import { and, eq, inArray } from "drizzle-orm";

import { CHAT_THREAD_CONTEXT_MODE } from "@stll/api-contract/chat-thread-shares";
import type {
  ChatThreadAuthorship,
  ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

import { member, user as authUser } from "@/api/db/auth-schema";
import { chatMessages } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { lockedChatThreadContextModeOnTx } from "@/api/handlers/chat/thread-shares/access";
import type { SafeId } from "@/api/lib/branded-types";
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
 * Who wrote a page of a shared thread: its owner and each message's author
 * (an answer's author is who asked), resolved through membership of the
 * thread's organization. One statement bounded by the page reads the authors
 * with their identities, and a second the owner only when they wrote none of
 * the page. Callers read it for a shared thread only, so a private thread's
 * page costs nothing.
 */
const readChatThreadAuthorshipOnTx = async ({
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
  if (!written.some((row) => row.authorId === ownerUserId)) {
    const owner = (
      await tx
        .select({ id: authUser.id, name: authUser.name, image: authUser.image })
        .from(authUser)
        .innerJoin(member, memberOf)
        .where(eq(authUser.id, ownerUserId))
        .limit(1)
    ).at(0);
    if (owner !== undefined) {
      identities.set(owner.id, owner);
    }
  }
  const personOf = (id: SafeId<"user">): ChatThreadPerson => {
    const found = identities.get(id);
    return found === undefined
      ? { type: "former_member", id }
      : { type: "member", id, name: found.name, image: found.image };
  };
  const authorOf = new Map(
    written.map((row) => [row.messageId, brandPersistedUserId(row.authorId)]),
  );
  return {
    type: "shared",
    owner: personOf(ownerUserId),
    authors: messageIds.flatMap((messageId) => {
      const authorId = authorOf.get(messageId);
      return authorId === undefined
        ? []
        : [{ messageId, author: personOf(authorId) }];
    }),
  };
};

/**
 * Who wrote a page the caller just read. `sharedBeforePage` is what the
 * thread read before the page said; a thread that read as private is asked
 * again after the page, so a share committed in between, and any message a
 * new co-worker wrote under it, is seen before the page is projected. A
 * thread still private pays for that one probe only.
 */
export const readPageAuthorshipOnTx = async ({
  sharedBeforePage,
  ...options
}: ReadChatThreadAuthorshipOptions & {
  sharedBeforePage: boolean;
}): Promise<ChatThreadAuthorship> => {
  const shared =
    sharedBeforePage ||
    (await lockedChatThreadContextModeOnTx({
      threadId: options.threadId,
      tx: options.tx,
    })) === CHAT_THREAD_CONTEXT_MODE.shared;
  return shared
    ? await readChatThreadAuthorshipOnTx(options)
    : { type: "private" };
};
