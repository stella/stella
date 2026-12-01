import { and, eq, inArray } from "drizzle-orm";

import type {
  ChatThreadAuthorship,
  ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";

import { member, user as authUser } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import type { ChatMessageAuthorId } from "@/api/handlers/chat/message-page";
import type { SafeId } from "@/api/lib/branded-types";

type ReadChatThreadAuthorshipOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  /** Whether the thread is shared; a private thread reads nothing. */
  shared: boolean;
  ownerUserId: SafeId<"user">;
  authors: readonly ChatMessageAuthorId[];
};

/**
 * Who wrote a page of a thread, for a shared thread only: its owner and each
 * message's author, resolved through membership of the thread's organization
 * in one statement bounded by the page. A private thread costs nothing.
 */
export const readChatThreadAuthorshipOnTx = async ({
  tx,
  organizationId,
  shared,
  ownerUserId,
  authors,
}: ReadChatThreadAuthorshipOptions): Promise<ChatThreadAuthorship> => {
  if (!shared) {
    return { type: "private" };
  }
  const ids = [
    ...new Set([ownerUserId, ...authors.map((author) => author.userId)]),
  ];
  const members = await tx
    .select({ id: authUser.id, name: authUser.name, image: authUser.image })
    .from(authUser)
    .innerJoin(
      member,
      and(
        eq(member.userId, authUser.id),
        eq(member.organizationId, organizationId),
      ),
    )
    .where(inArray(authUser.id, ids))
    .limit(ids.length);
  const byId = new Map(members.map((row) => [row.id, row]));
  const personOf = (id: SafeId<"user">): ChatThreadPerson => {
    const found = byId.get(id);
    return found === undefined
      ? { type: "former_member", id }
      : {
          type: "member",
          id: found.id,
          name: found.name,
          image: found.image,
        };
  };
  return {
    type: "shared",
    owner: personOf(ownerUserId),
    authors: authors.map((written) => ({
      messageId: written.messageId,
      author: personOf(written.userId),
    })),
  };
};
