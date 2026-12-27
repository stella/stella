import { count, eq, sql } from "drizzle-orm";

import {
  member,
  organization,
  organizationSsoPolicy,
} from "@/api/db/auth-schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { SsoManagementDb } from "@/api/lib/db/sso-management";
import { LIMITS } from "@/api/lib/limits";

type MemberLimitsDb = Pick<SsoManagementDb, "select">;

export const countOrganizationActiveSeats = async (
  db: MemberLimitsDb,
  organizationId: SafeId<"organization">,
): Promise<number> => {
  const rows = await db
    .select({ total: count() })
    .from(member)
    .where(eq(member.organizationId, organizationId));
  return rows.at(0)?.total ?? 0;
};

/**
 * The organization's member capacity, or null when nothing bounds it: the
 * value the member insert trigger enforces. The capacity function executes
 * on the owner connection only.
 */
export const readOrganizationMemberCapacity = async (
  db: MemberLimitsDb,
  organizationId: SafeId<"organization">,
): Promise<number | null> => {
  const rows = await db
    .select({
      capacity: sql<
        number | null
      >`organization_member_capacity(${organization.id})`,
    })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  return rows.at(0)?.capacity ?? null;
};

export type ReachedMemberLimit =
  /** The seat limit an administrator set, and can raise. */
  | "seat_limit_reached"
  /** The plan's member bound, or the most members any organization has. */
  | "member_limit_reached";

/**
 * The limit that keeps one more person out, or null while there is room. The
 * caller holds the organization's lock, so the count stands until it commits.
 */
export const readReachedMemberLimit = async (
  db: MemberLimitsDb,
  organizationId: SafeId<"organization">,
): Promise<ReachedMemberLimit | null> => {
  const capacity = await readOrganizationMemberCapacity(db, organizationId);
  const members = await countOrganizationActiveSeats(db, organizationId);
  if (
    members < LIMITS.organizationMembersCount &&
    (capacity === null || members < capacity)
  ) {
    return null;
  }
  const policy = (
    await db
      .select({ seatLimit: organizationSsoPolicy.seatLimit })
      .from(organizationSsoPolicy)
      .where(eq(organizationSsoPolicy.organizationId, organizationId))
      .limit(1)
  ).at(0);
  // The seat limit is named while it is the tightest bound, also when the plan
  // bounds the organization at the same number: raising it then answers with
  // the plan's bound.
  const seatLimit = policy?.seatLimit ?? null;
  return seatLimit !== null &&
    seatLimit === capacity &&
    members < LIMITS.organizationMembersCount
    ? "seat_limit_reached"
    : "member_limit_reached";
};
