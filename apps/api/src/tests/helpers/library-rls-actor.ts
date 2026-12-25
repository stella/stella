import { and, eq, inArray } from "drizzle-orm";

import { auditLogs } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { ActorFixture } from "@/api/tests/helpers/postgres-actor-workflow";

export type LibraryFixture = {
  testDb: ActorFixture["testDb"];
  ids: Pick<ActorFixture["ids"], "orgA" | "userA1">;
};

type LibraryRequest = {
  role: "intern" | "owner";
  method: string;
  /** The mounted route, with its parameters unresolved. */
  route: string;
};

/** A member of the fixture's organization, writing its library. */
export const libraryActor = ({ testDb, ids }: LibraryFixture) => {
  const { orgA: organizationId, userA1: userId } = ids;
  const context = ({ role, method, route }: LibraryRequest) => {
    const request = new Request(`https://example.test${route}`, { method });
    return {
      memberRole: sessionMemberRole(role),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      request,
      route,
      safeDb: createSafeDb(testDb, [], organizationId, userId),
      scopedDb: createScopedDb(testDb, [], organizationId, userId),
      audit: createAuditRecorder({
        organizationId,
        workspaceId: null,
        userId,
        request,
        server: null,
      }),
    };
  };
  const eventsOf = async (resourceIds: readonly string[]) =>
    resourceIds.length === 0
      ? []
      : await testDb
          .select({
            userId: auditLogs.userId,
            action: auditLogs.action,
            resourceId: auditLogs.resourceId,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, organizationId),
              inArray(auditLogs.resourceId, [...resourceIds]),
            ),
          );
  return { organizationId, userId, context, eventsOf };
};

export const LIBRARY_FORBIDDEN = {
  code: 403,
  response: { code: "forbidden", message: "Forbidden" },
} as const;
