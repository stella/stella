import { and, eq, inArray } from "drizzle-orm";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { auditLogs, searchProjectionRepairQueue } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { getRlsFixture } from "@/api/tests/security/rls-fixture";

type MatterFixture = Pick<
  Awaited<ReturnType<typeof getRlsFixture>>,
  "ids" | "testDb"
>;

type MatterRequest = {
  method: string;
  /** The mounted route, with its parameters unresolved. */
  route: string;
};

/** A member of the fixture's organization, writing in the matter they hold. */
export const matterActor = ({ testDb, ids }: MatterFixture) => {
  const { orgA: organizationId, userA1: userId, wsA1: workspaceId } = ids;
  const matter = { id: workspaceId, status: WORKSPACE_STATUS.active };
  const context = ({ method, route }: MatterRequest) => {
    const request = new Request(`https://example.test${route}`, { method });
    return {
      memberRole: sessionMemberRole("owner"),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      workspaceId,
      getWorkspaceAccess: async (id: string) =>
        await Promise.resolve(id === workspaceId ? matter : null),
      request,
      route,
      safeDb: createSafeDb(testDb, [workspaceId], organizationId, userId),
      scopedDb: createScopedDb(testDb, [workspaceId], organizationId, userId),
      audit: createAuditRecorder({
        organizationId,
        workspaceId,
        userId,
        request,
        server: null,
      }),
    };
  };
  /** The audit events and the search marks the write left for `sourceIds`. */
  const trailOf = async (sourceIds: readonly string[]) => ({
    events: await testDb
      .select({
        action: auditLogs.action,
        resourceType: auditLogs.resourceType,
        resourceId: auditLogs.resourceId,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          inArray(auditLogs.resourceId, [...sourceIds]),
        ),
      ),
    marks: await testDb
      .select({
        kind: searchProjectionRepairQueue.kind,
        sourceId: searchProjectionRepairQueue.sourceId,
      })
      .from(searchProjectionRepairQueue)
      .where(inArray(searchProjectionRepairQueue.sourceId, [...sourceIds])),
  });
  return { organizationId, userId, workspaceId, context, trailOf };
};
