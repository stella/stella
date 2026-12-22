import { and, eq } from "drizzle-orm";

import { auditLogs, legalLists } from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
} from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  FEATURE_REGISTRY,
  type FeatureId,
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";

type Route =
  | "/v1/lists/:workspaceId/item-comments"
  | "/v1/lists/:workspaceId/fact-extractions"
  | "/v1/workspaces/:workspaceId/reports/export";

const prepare = async (
  {
    target,
    context: actor,
    organizationId,
    userId,
    workspaceId,
    database,
  }: EntityWorkflow,
  route: Route,
) => {
  const principal = { organizationId, userId };
  const features: FeatureId[] =
    route === "/v1/workspaces/:workspaceId/reports/export"
      ? []
      : [LEGAL_LISTS_FEATURE_ID, LIST_VERIFICATION_FEATURE_ID];
  const grants = organizationFeatureGrants(organizationId, features);
  const featureAccessSnapshot = createFeatureAccessSnapshot({
    ...principal,
    decisions: new Map(
      features.map((featureId) => [
        featureId,
        decideFeatureAccess({
          ...principal,
          featureId,
          registry: FEATURE_REGISTRY,
          grants,
          membership: true,
          user: { email: `${userId}@example.test`, emailVerified: true },
        }),
      ]),
    ),
  });
  const scope = {
    ...principal,
    featureAccessSnapshot,
    serverValidatedWorkspaceIds: [workspaceId],
  };
  const scopedDb = createMembershipScopedDb(database, scope);
  const listId = createSafeId<"legalList">();
  if (features.length > 0) {
    await scopedDb(async (tx) => {
      await tx.insert(legalLists).values({
        id: listId,
        workspaceId,
        name: "Lease chronology",
        createdBy: userId,
      });
    });
  }
  const context = () => ({
    ...actor(
      new Request(
        `https://example.test${route.replace(":workspaceId", () => workspaceId)}`,
        { method: "POST" },
      ),
      route,
    ),
    params: { workspaceId },
    safeDb: createMembershipSafeDb(database, scope),
    scopedDb,
    featureAccessSnapshot,
  });
  const audits = async (
    resourceType: typeof auditLogs.$inferSelect.resourceType,
  ) =>
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            id: auditLogs.resourceId,
            action: auditLogs.action,
            userId: auditLogs.userId,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.workspaceId, workspaceId),
              eq(auditLogs.resourceType, resourceType),
            ),
          ),
    );

  return {
    context,
    organizationId,
    userId,
    workspaceId,
    scopedDb,
    target,
    audits,
    listId,
  };
};

export const withMatterWrite = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void>,
  route: Route,
) =>
  await withEntityWorkflow(
    databaseUrl,
    async (fixture) => await run(await prepare(fixture, route)),
  );
