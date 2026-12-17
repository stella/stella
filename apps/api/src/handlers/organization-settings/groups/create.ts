import { panic, Result } from "better-result";

import { organizationGroups } from "@/api/db/schema";
import { createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";

import { groupBody, groupFields, groupWrite, groupWriteError } from "./common";

const createGroup = createSafeRootHandler(
  {
    effect: "write",
    permissions: groupWrite.permissions,
    realtime: groupWrite.realtime,
    accountAccess: groupWrite.accountAccess,
    aggregateMutation: {
      type: "independent",
      reason:
        "The organization and name key unique index serializes duplicate names for a single group insert.",
    },
    contract: "patch",
    mcp: {
      type: "capability",
      reason: "organization_admin",
      consumesServices: false,
    },
    description:
      "Create an empty knowhow group in the active organization. Group names are unique regardless of case.",
    body: groupBody,
  },
  async function* ({ safeDb, session, user, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const result = await safeDb(async (tx) => {
      const [group] = await tx
        .insert(organizationGroups)
        .values({
          ...groupFields(body),
          organizationId,
          createdBy: user.id,
        })
        .returning({ id: organizationGroups.id });
      if (!group) {
        return panic("Group insert returned no row");
      }
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        metadata: { field: "organizationGroup", groupId: group.id },
      });
      return group;
    });
    return Result.ok(yield* result.mapError(groupWriteError));
  },
);

export default createGroup;
