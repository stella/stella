import { and, eq } from "drizzle-orm";

import { auditLogs, legalLists } from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resolveFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import { createSafeId } from "@/api/lib/branded-types";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";
import {
  type DefinitionFixture,
  withOverlappingWrites,
} from "@/api/tests/helpers/definition-workflow";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";

type ListScenario = "create" | "rename";

const seedLists = async (
  {
    db,
    organizationId,
    workspaceId,
    actorUserId,
    context,
    pending,
  }: DefinitionFixture,
  scenario: ListScenario,
) => {
  const target = {
    id: createSafeId<"legalList">(),
    name: "Diligence",
    createdBy: actorUserId,
    description: "Purchaser review",
    purpose: null,
    status: "active" as const,
  };
  const others = Array.from(
    {
      length: scenario === "create" ? LIMITS.legalListsPerWorkspace - 2 : 1,
    },
    () => ({ ...target, id: createSafeId<"legalList">() }),
  );
  const lists = [target, ...others];
  const scoped = createScopedDb(
    markRlsDatabase(db),
    [workspaceId],
    organizationId,
    actorUserId,
  );
  await scoped(async (tx) => {
    await tx
      .insert(legalLists)
      .values(lists.map((row) => ({ ...row, workspaceId })));
  });
  const access = async (role: "intern" | "owner") => {
    const { user, scopedDb } = context(role);
    return await scopedDb(
      async (tx) =>
        await resolveFeatureAccessSnapshot({
          tx,
          organizationId,
          userId: user.id,
          grants: organizationFeatureGrants(organizationId, [
            LEGAL_LISTS_FEATURE_ID,
          ]),
        }),
    );
  };
  const snapshots = {
    owner: await access("owner"),
    intern: await access("intern"),
  };
  const read = async () => {
    await Promise.all(pending);
    return await scoped(async (tx) => ({
      lists: new Set(
        await tx
          .select({
            id: legalLists.id,
            createdBy: legalLists.createdBy,
            name: legalLists.name,
            description: legalLists.description,
            purpose: legalLists.purpose,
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
    others,
    lists,
    before: { lists: new Set(lists), events: [] },
    context: (
      role: "intern" | "owner",
      compete?: () => Promise<unknown>,
      suffix: "" | "/sections" | "/columns" = "",
    ) => {
      const method = scenario === "create" ? "PUT" : "PATCH";
      const request = new Request(
        `https://example.test/v1/lists/${workspaceId}${suffix}`,
        {
          method: suffix === "" ? method : "POST",
        },
      );
      return {
        ...context(role, compete, request),
        workspaceId,
        params: { workspaceId },
        featureAccessSnapshot: snapshots[role],
        route: `/v1/lists/:workspaceId${suffix}`,
      };
    },
  };
};

export const withListWrites = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedLists>>) => Promise<void>,
  scenario: ListScenario,
) =>
  await withOverlappingWrites(
    databaseUrl,
    async (fixture) => {
      await run(await seedLists(fixture, scenario));
    },
    "matter",
  );
