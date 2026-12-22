import { panic } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  auditLogs,
  entities,
  entityVersions,
  fields,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";

const prepare = async (fixture: EntityWorkflow) => {
  const {
    database,
    organizationId,
    workspaceId,
    userId,
    propertyIds,
    target,
    sibling,
    before,
  } = fixture;
  const targetWorkspaceId = createSafeId<"workspace">();
  const scope = [workspaceId, targetWorkspaceId];
  const parentId = createSafeId<"entity">();
  const folder = {
    id: parentId,
    name: "Signed",
    kind: "folder" as const,
    workspaceId: targetWorkspaceId,
    parentId: null,
    readOnly: false,
  };
  const mapping = propertyIds.map((name) => ({
    name,
    id: createSafeId<"property">(),
  }));
  await database.insert(workspaces).values({
    id: targetWorkspaceId,
    name: "Destination",
    reference: targetWorkspaceId,
    organizationId,
  });
  await database
    .insert(workspaceMembers)
    .values({ workspaceId: targetWorkspaceId, userId });
  const scopedDb = createScopedDb(database, scope, organizationId, userId);
  const name = "Lease";
  const accessible = await scopedDb(async (tx) => {
    await tx.insert(entities).values(folder);
    await tx.insert(properties).values(
      scope.map((id) => ({
        id: createSafeId<"property">(),
        workspaceId: id,
        name: "Documents",
        content: { type: "file" as const, version: 1 as const },
        tool: { type: "manual-input" as const, version: 1 as const },
        status: "fresh" as const,
        system: true,
      })),
    );
    await tx.insert(properties).values(
      mapping.map((column) => ({
        ...column,
        workspaceId: targetWorkspaceId,
        status: "fresh" as const,
        content: { version: 1 as const, type: "text" as const },
        tool: { version: 1 as const, type: "manual-input" as const },
      })),
    );
    await tx
      .update(entities)
      .set({ name })
      .where(
        and(eq(entities.workspaceId, workspaceId), eq(entities.id, target.id)),
      );
    await tx
      .update(entityVersions)
      .set({ label: sql`'Draft ' || ${entityVersions.versionNumber}` })
      .where(
        and(
          eq(entityVersions.workspaceId, workspaceId),
          eq(entityVersions.entityId, target.id),
        ),
      );
    return await tx
      .select({ id: workspaces.id, status: workspaces.status })
      .from(workspaces)
      .innerJoin(
        workspaceMembers,
        eq(workspaces.id, workspaceMembers.workspaceId),
      )
      .where(
        and(
          eq(workspaces.organizationId, organizationId),
          eq(workspaceMembers.userId, userId),
        ),
      );
  });
  const getWorkspaceAccess = async (id: SafeId<"workspace">) =>
    accessible.find((row) => row.id === id) ?? null;
  const input = (entityId: SafeId<"entity">) => {
    const request = new Request(
      `https://example.test/v1/entities/${workspaceId}/copy-to-workspace`,
      { method: "POST" },
    );
    return {
      ...fixture.context(
        request,
        "/v1/entities/:workspaceId/copy-to-workspace",
      ),
      safeDb: createSafeDb(database, scope, organizationId, userId),
      scopedDb,
      getWorkspaceAccess,
      createAuditRecorder: (options?: {
        workspaceId?: SafeId<"workspace"> | null;
      }) =>
        createAuditRecorder({
          organizationId,
          workspaceId: options?.workspaceId ?? workspaceId,
          userId,
          request,
          server: null,
        }),
      body: {
        entityId,
        targetWorkspaceId,
        targetParentId: parentId,
        deleteSource: true,
      },
    };
  };
  const read = async () =>
    await scopedDb(async (tx) => ({
      documents: new Set(
        await tx
          .select({
            workspaceId: entities.workspaceId,
            id: entities.id,
            name: entities.name,
            kind: entities.kind,
            parentId: entities.parentId,
            readOnly: entities.readOnly,
          })
          .from(entities)
          .where(inArray(entities.workspaceId, scope)),
      ),
      history: new Set(
        await tx
          .select({
            workspaceId: entityVersions.workspaceId,
            entityId: entityVersions.entityId,
            versionNumber: entityVersions.versionNumber,
            label: entityVersions.label,
            current: sql<boolean>`${entities.currentVersionId} = ${entityVersions.id}`,
            propertyId: fields.propertyId,
            content: fields.content,
          })
          .from(entityVersions)
          .innerJoin(entities, eq(entities.id, entityVersions.entityId))
          .leftJoin(
            fields,
            and(
              eq(fields.entityVersionId, entityVersions.id),
              eq(fields.workspaceId, entityVersions.workspaceId),
            ),
          )
          .where(inArray(entityVersions.workspaceId, scope)),
      ),
      events: new Set(
        await tx
          .select({
            action: auditLogs.action,
            userId: auditLogs.userId,
            workspaceId: auditLogs.workspaceId,
            resourceId: auditLogs.resourceId,
            changes: auditLogs.changes,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, organizationId),
              eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY),
            ),
          ),
      ),
    }));
  const history = [...before.versions].flatMap((version) =>
    [...before.fields]
      .filter((field) => field.entityVersionId === version.id)
      .map(({ propertyId, content }) => ({
        workspaceId,
        entityId: version.entityId,
        versionNumber: version.versionNumber,
        label:
          version.entityId === target.id
            ? `Draft ${version.versionNumber}`
            : null,
        current:
          version.id === target.currentVersionId ||
          version.id === sibling.currentVersionId,
        propertyId,
        content,
      })),
  );
  const movedHistory = (id: string) =>
    new Set(
      history.map((row) =>
        row.entityId === target.id
          ? {
              ...row,
              workspaceId: targetWorkspaceId,
              entityId: id,
              propertyId:
                mapping.find((column) => column.name === row.propertyId)?.id ??
                panic("Missing transfer property"),
            }
          : row,
      ),
    );
  const source = {
    workspaceId,
    id: target.id,
    name,
    kind: target.kind,
    parentId: null,
    readOnly: false,
  };
  const neighbor = {
    ...source,
    id: sibling.id,
    name: "Read fixture row",
    readOnly: true,
  };
  return {
    input,
    read,
    source,
    neighbor,
    folder,
    movedHistory,
    userId,
    before: {
      documents: new Set([source, neighbor, folder]),
      history: new Set(history),
      events: new Set(),
    },
  };
};

export const withEntityTransfer = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void>,
) =>
  await withEntityWorkflow(databaseUrl, async (fixture) => {
    await run(await prepare(fixture));
  });
