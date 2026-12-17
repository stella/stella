import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { abortableTx } from "@/api/db/safe-db";
import { organizationGroups } from "@/api/db/schema";
import { guardSkillGroupRemoval } from "@/api/lib/agent-skills/grant-store";
import { createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";

import { groupNotFound, groupParams, groupWrite } from "./common";

const deleteGroup = createSafeRootHandler(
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
      "Delete a knowhow group and its roster. Everyone stays in the organization.",
    params: groupParams,
  },
  async function* ({ safeDb, session, params: { groupId }, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const deleted = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        await guardSkillGroupRemoval(tx, organizationId, groupId, null);
        const [group] = await tx
          .delete(organizationGroups)
          .where(
            and(
              eq(organizationGroups.organizationId, organizationId),
              eq(organizationGroups.id, groupId),
            ),
          )
          .returning({ id: organizationGroups.id });
        if (!group) {
          return false;
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: organizationId,
          metadata: { field: "organizationGroup", groupId },
        });
        return true;
      }),
    );
    if (!deleted) {
      return Result.err(groupNotFound());
    }
    return Result.ok({ success: true });
  },
);

export default deleteGroup;
