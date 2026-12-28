import { panic } from "better-result";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { OrganizationRoleName } from "@stll/auth-model";

import { member, user } from "@/api/db/auth-schema";
import { workspaceMembers } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import {
  memberReachesMatterSql,
  memberReachesMattersSql,
} from "@/api/lib/workspaces/authorized-workspace-ids";

const OUTSIDE_ROLE = "external" satisfies OrganizationRoleName;

type MentionablePeopleScope = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  /** Who is asking. */
  viewerId: SafeId<"user">;
};

type ReadMentionablePeopleOptions = MentionablePeopleScope & {
  /** Only these people, where a write checks the ones it names. */
  userIds?: readonly string[];
  /** Further restrictions on the membership, e.g. who can finish an item. */
  where?: SQL | undefined;
};

/**
 * The people a comment in this matter may name: everyone who can open the
 * matter now, by the database's own access rule, whether they are assigned to
 * it or reach it through their role. An outside collaborator is offered only
 * the matter's assigned members, whom they can already see: commenting must
 * not hand them the firm's directory. A matter being deleted, or one the
 * viewer cannot open, names nobody.
 */
export const readMentionablePeople = async (
  tx: Pick<Transaction, "select">,
  {
    organizationId,
    userIds,
    viewerId,
    where,
    workspaceId,
  }: ReadMentionablePeopleOptions,
) => {
  const viewers = await tx
    .select({
      name: user.name,
      reachesMatter: memberReachesMattersSql(
        { organizationId: member.organizationId, userId: member.userId },
        sql`ARRAY[${workspaceId}::text]`,
      ),
      role: member.role,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.userId, viewerId),
      ),
    )
    .limit(1);
  const viewer = viewers.at(0) ?? panic("The caller's membership is missing");
  if (!viewer.reachesMatter) {
    return { people: [], viewerName: viewer.name };
  }
  const assigned = tx
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspaceId));

  // The organization's membership limit bounds the list.
  const read = await readBounded(
    tx
      .select({
        userId: member.userId,
        name: user.name,
        email: user.email,
        image: user.image,
      })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(member.organizationId, organizationId),
          isNull(user.deletedAt),
          where,
          userIds === undefined
            ? undefined
            : inArray(member.userId, [...userIds]),
          viewer.role === OUTSIDE_ROLE
            ? inArray(member.userId, assigned)
            : undefined,
          memberReachesMatterSql(
            { organizationId: member.organizationId, userId: member.userId },
            workspaceId,
          ),
        ),
      )
      .orderBy(asc(user.name), asc(member.userId)),
    LIMITS.organizationMembersCount,
  );
  return read.type === "overflow"
    ? panic("Organization members exceed the membership limit")
    : { people: read.rows, viewerName: viewer.name };
};
