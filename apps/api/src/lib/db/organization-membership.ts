import { and, count, eq, isNull } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import type { RootDatabase } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

type OrganizationMembershipLookup = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

export const findOrganizationMembership = async (
  db: Pick<RootDatabase, "select">,
  { organizationId, userId }: OrganizationMembershipLookup,
) =>
  (
    await db
      .select({ id: member.id, role: member.role })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        ),
      )
      .limit(1)
  ).at(0);

/** Whether the account is neither deleted nor paused, and belongs to the organization now. */
export const isStandingMember = async (
  db: Pick<RootDatabase, "select">,
  { organizationId, userId }: OrganizationMembershipLookup,
): Promise<boolean> =>
  (
    await db
      .select({ id: member.id })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
          isNull(user.deletedAt),
          isNull(user.accessPauseId),
        ),
      )
      .limit(1)
  ).length > 0;

export const countOrganizationOwners = async (
  db: Pick<RootDatabase, "select">,
  organizationId: SafeId<"organization">,
): Promise<number> => {
  const [owners] = await db
    .select({ count: count() })
    .from(member)
    .where(
      and(eq(member.organizationId, organizationId), eq(member.role, "owner")),
    );
  return owners?.count ?? 0;
};
