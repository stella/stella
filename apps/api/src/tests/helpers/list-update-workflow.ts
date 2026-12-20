import { and, eq } from "drizzle-orm";

import { auditLogs, legalLists } from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resolveFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import { createSafeId } from "@/api/lib/branded-types";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import {
  type DefinitionFixture,
  withOverlappingWrites,
} from "@/api/tests/helpers/definition-workflow";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";

const seedLists = async ({
  db,
  organizationId,
  workspaceId,
  actorUserId,
  context,
  pending,
}: DefinitionFixture) => {
  const target = {
    id: createSafeId<"legalList">(),
    name: "Diligence",
    description: "Purchaser review",
    status: "active" as const,
  };
  const sibling = { ...target, id: createSafeId<"legalList">() };
  const scoped = createScopedDb(
    markRlsDatabase(db),
    [workspaceId],
    organizationId,
    actorUserId,
  );
  const featureAccessSnapshot = await scoped(async (tx) => {
    await tx.insert(legalLists).values(
      [target, sibling].map((row) => ({
        ...row,
        workspaceId,
        createdBy: actorUserId,
      })),
    );
    return await resolveFeatureAccessSnapshot({
      tx,
      organizationId,
      userId: actorUserId,
      grants: organizationFeatureGrants(organizationId, [
        LEGAL_LISTS_FEATURE_ID,
      ]),
    });
  });
  const read = async () => {
    await Promise.all(pending);
    return await scoped(async (tx) => ({
      lists: new Set(
        await tx
          .select({
            id: legalLists.id,
            name: legalLists.name,
            description: legalLists.description,
            status: legalLists.status,
          })
          .from(legalLists)
          .where(eq(legalLists.workspaceId, workspaceId)),
      ),
      events: await tx
        .select({
          action: auditLogs.action,
          resourceId: auditLogs.resourceId,
          userId: auditLogs.userId,
          changes: auditLogs.changes,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.workspaceId, workspaceId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.LEGAL_LIST),
          ),
        )
        .orderBy(auditLogs.createdAt, auditLogs.id),
    }));
  };
  return {
    actorUserId,
    read,
    pending,
    target,
    sibling,
    context: (compete?: () => Promise<unknown>) => ({
      ...context("owner", compete),
      workspaceId,
      featureAccessSnapshot,
      request: new Request(`https://example.test/v1/lists/${workspaceId}`, {
        method: "PATCH",
      }),
      route: "/v1/lists/:workspaceId",
    }),
  };
};

export const withListUpdates = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedLists>>) => Promise<void>,
) =>
  await withOverlappingWrites(
    databaseUrl,
    async (fixture) => {
      await run(await seedLists(fixture));
    },
    "matter",
  );
