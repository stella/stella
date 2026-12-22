import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { organizationGroups } from "@/api/db/schema";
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
      type: "independent",
      reason:
        "A single group delete cascades to its memberships through the organization-scoped foreign key.",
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
      safeDb(async (tx) => {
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
