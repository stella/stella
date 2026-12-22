import { and, count, eq } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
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
