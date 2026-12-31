import { and, eq, inArray } from "drizzle-orm";

import type { ChatThreadPerson } from "@stll/api-contract/chat-thread-shares";

import { member, user as authUser } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * How a chat names a person: through membership of its organization. A member
 * has a name and a face; anyone else is a `former_member` with an id alone.
 */

type MemberIdentity = { name: string; image: string | null };

/** `identity` is null for a person who is not a member of the organization. */
export const chatThreadPersonOf = (
  id: string,
  identity: MemberIdentity | null,
): ChatThreadPerson =>
  identity === null
    ? { type: "former_member", id }
    : { type: "member", id, name: identity.name, image: identity.image };

type ReadChatThreadPersonsOptions = {
  organizationId: SafeId<"organization">;
  tx: Pick<Transaction, "select">;
  userIds: readonly string[];
};

/** Names each of `userIds` as the chat does. One statement. */
export const readChatThreadPersonsOnTx = async ({
  organizationId,
  tx,
  userIds,
}: ReadChatThreadPersonsOptions): Promise<
  (id: SafeId<"user">) => ChatThreadPerson
> => {
  const wanted = [...new Set(userIds)];
  const found =
    wanted.length === 0
      ? []
      : await tx
          .select({
            id: authUser.id,
            name: authUser.name,
            image: authUser.image,
          })
          .from(authUser)
          .innerJoin(
            member,
            and(
              eq(member.userId, authUser.id),
              eq(member.organizationId, organizationId),
            ),
          )
          .where(inArray(authUser.id, wanted))
          .limit(wanted.length);
  const identities = new Map<string, MemberIdentity>(
    found.map((row) => [row.id, row]),
  );
  return (id) => chatThreadPersonOf(id, identities.get(id) ?? null);
};
