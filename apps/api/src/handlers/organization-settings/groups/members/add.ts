import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { ORGANIZATION_GROUP_ERROR } from "@stll/api-contract/organization-groups";

import { member } from "@/api/db/auth-schema";
import { organizationGroupMembers, organizationGroups } from "@/api/db/schema";
import { lockSkillAccess } from "@/api/lib/agent-skills/grant-store";
import { createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";

import { groupNotFound, groupWrite, membershipParams } from "../common";

const missingMember = () =>
  new HandlerError({
    status: 404,
    code: ORGANIZATION_GROUP_ERROR.memberNotFound,
    message:
      "Organization member not found. Choose a current member's user ID.",
  });

const addGroupMember = createSafeRootHandler(
  {
    effect: "write",
    permissions: groupWrite.permissions,
    realtime: groupWrite.realtime,
    accountAccess: groupWrite.accountAccess,
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["skillReviewPolicyCapacity"],
    },
    contract: "patch",
    mcp: {
      type: "capability",
      reason: "organization_admin",
      consumesServices: false,
    },
    description:
      "Add an organization member to a knowhow group by user ID. Repeating the request leaves the membership unchanged.",
    params: membershipParams,
  },
  async function* ({
    safeDb,
    session,
    user,
    params: { groupId, userId },
    recordAuditEvent,
  }) {
    const organizationId = session.activeOrganizationId;
    const result = await safeDb(async (tx) => {
      await lockSkillAccess(tx, organizationId);
      const [group] = await tx
        .select({ id: organizationGroups.id })
        .from(organizationGroups)
        .where(
          and(
            eq(organizationGroups.organizationId, organizationId),
            eq(organizationGroups.id, groupId),
          ),
        )
        .limit(1);
      if (!group) {
        return "missing_group" as const;
      }
      const [target] = await tx
        .select({ userId: member.userId })
        .from(member)
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, userId),
          ),
        )
        .limit(1);
      if (!target) {
        return "missing_member" as const;
      }
      const [added] = await tx
        .insert(organizationGroupMembers)
        .values({ organizationId, groupId, userId, addedBy: user.id })
        .onConflictDoNothing()
        .returning({ userId: organizationGroupMembers.userId });
      if (added) {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: organizationId,
          metadata: {
            field: "organizationGroup",
            groupId,
            change: "memberAdded",
            userId: added.userId,
          },
        });
      }
      return "present" as const;
    });
    // Either parent may have left after the lookup. The composite FKs
    // decide membership at insert time, including in that race.
    const outcome = yield* result.mapError((error) => {
      if (
        isPgConstraintError(
          error,
          PG_ERROR.FOREIGN_KEY_VIOLATION,
          "organization_group_members_group_fk",
        )
      ) {
        return groupNotFound();
      }
      if (
        isPgConstraintError(
          error,
          PG_ERROR.FOREIGN_KEY_VIOLATION,
          "organization_group_members_member_fk",
        )
      ) {
        return missingMember();
      }
      return error;
    });
    if (outcome === "missing_group") {
      return Result.err(groupNotFound());
    }
    if (outcome === "missing_member") {
      return Result.err(missingMember());
    }
    return Result.ok({ success: true });
  },
);

export default addGroupMember;
