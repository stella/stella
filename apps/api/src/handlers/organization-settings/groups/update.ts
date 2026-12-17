import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { organizationGroups } from "@/api/db/schema";
import { createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";

import {
  groupBody,
  groupFields,
  groupNotFound,
  groupParams,
  groupWrite,
  groupWriteError,
} from "./common";

const updateGroup = createSafeRootHandler(
  {
    effect: "write",
    permissions: groupWrite.permissions,
    realtime: groupWrite.realtime,
    accountAccess: groupWrite.accountAccess,
    aggregateMutation: {
      type: "independent",
      reason:
        "A single group row is updated and the organization and name key unique index enforces uniqueness.",
    },
    contract: "patch",
    mcp: {
      type: "capability",
      reason: "organization_admin",
      consumesServices: false,
    },
    description:
      "Rename a knowhow group. Omit description to keep it or pass null to clear it.",
    params: groupParams,
    body: groupBody,
  },
  async function* ({
    safeDb,
    session,
    params: { groupId },
    body,
    recordAuditEvent,
  }) {
    const organizationId = session.activeOrganizationId;
    const result = await safeDb(async (tx) => {
      const [group] = await tx
        .update(organizationGroups)
        .set({ ...groupFields(body), updatedAt: new Date() })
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
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        metadata: { field: "organizationGroup", groupId },
      });
      return true;
    });
    const updated = yield* result.mapError(groupWriteError);
    if (!updated) {
      return Result.err(groupNotFound());
    }
    return Result.ok({ success: true });
  },
);

export default updateGroup;
