import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import {
  auditLogs,
  entities,
  entityVersions,
  fields,
  workspaceMembers,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";

type Matter = Awaited<ReturnType<typeof seedEntityReadScaling>>;

const prepareDocuments = async ({
  db,
  organizationId,
  workspaceId,
  userId,
  propertyIds,
  rows,
  history,
  textValue,
}: Matter) => {
  const createdAt = new Date();
  await recordNewOrganizationAccessState(db, {
    organizationId,
    now: createdAt,
  });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "owner",
    createdAt,
  });
  await db.insert(workspaceMembers).values({ workspaceId, userId });
  const first = rows.at(0) ?? panic("Missing document");
  const second = rows.at(1) ?? panic("Missing sibling");
  const latest = history.at(-1) ?? panic("Missing history");
  const target = {
    id: first.id,
    currentVersionId: latest.id,
    kind: "document",
    readOnly: false,
  };
  const sibling = {
    id: second.id,
    currentVersionId: second.versionId,
    kind: "document",
    readOnly: true,
  };
  await db
    .update(entities)
    .set({ currentVersionId: latest.id })
    .where(eq(entities.id, target.id));
  await db
    .update(entities)
    .set({ readOnly: true })
    .where(eq(entities.id, sibling.id));
  const versions = [
    ...rows.map(({ id, versionId }) => ({
      id: versionId,
      entityId: id,
      versionNumber: 1,
    })),
    ...history.map(({ id, entityId, versionNumber }) => ({
      id,
      entityId,
      versionNumber,
    })),
  ];
  const values = versions.flatMap(({ id }) =>
    propertyIds.map((propertyId) => ({
      entityVersionId: id,
      propertyId,
      content: { type: "text", version: 1, value: textValue },
    })),
  );
  const before = {
    entities: new Set([target, sibling]),
    versions: new Set(versions),
    fields: new Set(values),
    events: [],
  };
  return { target, sibling, before };
};

const entityWorkflow = async (seed: Matter) => {
  const { db, organizationId, workspaceId, userId } = seed;
  const documents = await prepareDocuments(seed);
  // The scaling fixture's transaction wrapper omits matter RLS.
  const database = markRlsDatabase(db);
  const scope = [workspaceId];
  const scopedDb = createScopedDb(database, scope, organizationId, userId);
  const context = (request: Request, route: ApiRoutePath) => ({
    workspaceId,
    request,
    route,
    memberRole: sessionMemberRole("owner"),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    safeDb: createSafeDb(database, scope, organizationId, userId),
    scopedDb,
    audit: createAuditRecorder({
      organizationId,
      workspaceId,
      userId,
      request,
      server: null,
    }),
  });
  const read = async () =>
    await scopedDb(async (tx) => ({
      entities: new Set(
        await tx
          .select({
            id: entities.id,
            currentVersionId: entities.currentVersionId,
            kind: entities.kind,
            readOnly: entities.readOnly,
          })
          .from(entities)
          .where(eq(entities.workspaceId, workspaceId)),
      ),
      versions: new Set(
        await tx
          .select({
            id: entityVersions.id,
            entityId: entityVersions.entityId,
            versionNumber: entityVersions.versionNumber,
          })
          .from(entityVersions)
          .where(eq(entityVersions.workspaceId, workspaceId)),
      ),
      fields: new Set(
        await tx
          .select({
            entityVersionId: fields.entityVersionId,
            propertyId: fields.propertyId,
            content: fields.content,
          })
          .from(fields)
          .where(eq(fields.workspaceId, workspaceId)),
      ),
      events: await tx
        .select({
          action: auditLogs.action,
          resourceId: auditLogs.resourceId,
          userId: auditLogs.userId,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.workspaceId, workspaceId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY),
          ),
        ),
    }));
  return {
    ...documents,
    database,
    organizationId,
    workspaceId,
    userId,
    propertyIds: seed.propertyIds,
    context,
    scopedDb,
    read,
  };
};

export type EntityWorkflow = Awaited<ReturnType<typeof entityWorkflow>>;

export const withEntityWorkflow = async (
  databaseUrl: string,
  run: (fixture: EntityWorkflow) => Promise<void>,
  { max = 1 }: { max?: number } = {},
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient({ max });
    const seed = await seedEntityReadScaling(db, 2);
    try {
      await run(await entityWorkflow(seed));
    } finally {
      await seed.cleanup();
    }
  });
