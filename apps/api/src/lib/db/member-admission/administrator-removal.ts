import { and, eq, sql } from "drizzle-orm";

import {
  invitation,
  member,
  organizationMemberRemoval,
  organizationSsoPendingMember,
  user,
} from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * The record that an administrator removed somebody. It keeps them out of the
 * organization until an administrator lets them back in. The member row is the
 * lock: a removal needs the row, a way in needs it gone, and the insert trigger
 * looks for the record once the insert no longer waits for a removal.
 */

type AdministratorRemoval = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  memberId: string;
  removedBy: SafeId<"user">;
};

/**
 * In the removal's transaction, while it holds the member row and before it
 * deletes it; when that membership has ended already, nothing changes.
 * It also settles what the person had open: neither a request nor an invitation
 * to their address from before may bring them back. That comes before their
 * sessions end, because an acceptance holds the invitation before the session.
 */
export const recordAdministratorRemoval = async (
  tx: Transaction,
  { organizationId, userId, memberId, removedBy }: AdministratorRemoval,
): Promise<void> => {
  // In milliseconds, as the time of an invitation is read.
  const removedAt = sql<Date>`date_trunc('milliseconds', clock_timestamp())`;
  // audit: skip - removeOrganizationMemberInTransaction records the removal in this transaction.
  const recorded = await tx
    .insert(organizationMemberRemoval)
    .select(
      tx
        .select({
          organizationId: member.organizationId,
          userId: member.userId,
          removedBy: sql<string>`${removedBy}::text`.as("removed_by"),
          removedAt: removedAt.as("removed_at"),
        })
        .from(member)
        .where(
          and(
            eq(member.id, memberId),
            eq(member.organizationId, organizationId),
            eq(member.userId, userId),
          ),
        ),
    )
    .onConflictDoUpdate({
      target: [
        organizationMemberRemoval.organizationId,
        organizationMemberRemoval.userId,
      ],
      set: { removedBy, removedAt },
    })
    .returning({ userId: organizationMemberRemoval.userId });
  if (recorded.length === 0) {
    // What is open now was made after that membership ended.
    return;
  }
  // Also a declined one: it was answered before they were a member, and would
  // keep the directory from asking again.
  // audit: skip - removeOrganizationMemberInTransaction records the removal in this transaction.
  await tx
    .delete(organizationSsoPendingMember)
    .where(
      and(
        eq(organizationSsoPendingMember.organizationId, organizationId),
        eq(organizationSsoPendingMember.userId, userId),
      ),
    );
  // audit: skip - removeOrganizationMemberInTransaction records the removal in this transaction.
  await tx.delete(invitation).where(
    and(
      eq(invitation.organizationId, organizationId),
      eq(invitation.status, "pending"),
      eq(
        invitation.email,
        tx
          .select({ email: user.email })
          .from(member)
          .innerJoin(user, eq(user.id, member.userId))
          .where(
            and(
              eq(member.id, memberId),
              eq(member.organizationId, organizationId),
              eq(member.userId, userId),
            ),
          ),
      ),
    ),
  );
};

/** For account deletion, which keeps the account's row without its content. */
export const forgetAccountRemovals = async (
  tx: Transaction,
  userId: SafeId<"user">,
): Promise<void> => {
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx
    .delete(organizationMemberRemoval)
    .where(eq(organizationMemberRemoval.userId, userId));
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx
    .update(organizationMemberRemoval)
    .set({ removedBy: null })
    .where(eq(organizationMemberRemoval.removedBy, userId));
};
