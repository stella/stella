import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { ORGANIZATION_GROUP_ERROR } from "@stll/api-contract/organization-groups";

import { abortableTx } from "@/api/db/safe-db";
import { organizationGroupMembers } from "@/api/db/schema";
import { guardSkillGroupRemoval } from "@/api/lib/agent-skills/grant-store";
import { createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { groupWrite, membershipParams } from "../common";

const removeGroupMember = createSafeRootHandler(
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
      "Remove a user from one knowhow group. Their organization membership and other groups stay unchanged.",
    params: membershipParams,
  },
  async function* ({
    safeDb,
    session,
    params: { groupId, userId },
    recordAuditEvent,
  }) {
    const organizationId = session.activeOrganizationId;
    const removed = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        await guardSkillGroupRemoval(tx, organizationId, groupId, userId);
        const [row] = await tx
          .delete(organizationGroupMembers)
          .where(
            and(
              eq(organizationGroupMembers.organizationId, organizationId),
              eq(organizationGroupMembers.groupId, groupId),
              eq(organizationGroupMembers.userId, userId),
            ),
          )
          .returning({ userId: organizationGroupMembers.userId });
        if (!row) {
          return false;
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: organizationId,
          metadata: {
            field: "organizationGroup",
            groupId,
            change: "memberRemoved",
            userId: row.userId,
          },
        });
        return true;
      }),
    );
    if (!removed) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: ORGANIZATION_GROUP_ERROR.memberNotFound,
          message:
            "Group membership not found. List the organization's groups to refresh the roster.",
        }),
      );
    }
    return Result.ok({ success: true });
  },
);

export default removeGroupMember;
