import { and, eq } from "drizzle-orm";

import {
  auditLogs,
  entities,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";

const readSelection = async ({
  read,
  scopedDb,
  organizationId,
  workspaceId,
}: EntityWorkflow) => {
  const saved = await read();
  const folderVersions = new Map(
    [...saved.entities]
      .filter((row) => row.kind === "folder")
      .map((row) => [row.id, row.currentVersionId]),
  );
  const details = await scopedDb(async (tx) => ({
    tree: new Set(
      await tx
        .select({
          id: entities.id,
          name: entities.name,
          parentId: entities.parentId,
          createdBy: entities.createdBy,
        })
        .from(entities)
        .where(eq(entities.workspaceId, workspaceId)),
    ),
    events: new Set(
      await tx
        .select({
          userId: auditLogs.userId,
          resourceId: auditLogs.resourceId,
          action: auditLogs.action,
          changes: auditLogs.changes,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.workspaceId, workspaceId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY),
          ),
        ),
    ),
    repairs: new Set(
      await tx
        .select({
          kind: searchProjectionRepairQueue.kind,
          sourceId: searchProjectionRepairQueue.sourceId,
        })
        .from(searchProjectionRepairQueue)
        .where(eq(searchProjectionRepairQueue.organizationId, organizationId)),
    ),
  }));
  return {
    ...details,
    eventCount: saved.events.length,
    fields: saved.fields,
    documents: new Set(
      [...saved.entities].filter((row) => row.kind === "document"),
    ),
    folders: new Set(
      [...saved.entities]
        .filter((row) => row.kind === "folder")
        .map(({ id, readOnly }) => ({ id, readOnly })),
    ),
    versions: new Set(
      [...saved.versions].map((row) =>
        folderVersions.get(row.entityId) === row.id
          ? {
              entityId: row.entityId,
              versionNumber: row.versionNumber,
              current: true,
            }
          : row,
      ),
    ),
  };
};

const seedSelection = async (fixture: EntityWorkflow) => {
  const { target, sibling, workspaceId } = fixture;
  const folder = {
    id: createSafeId<"entity">(),
    name: "Evidence",
    parentId: null,
    createdBy: null,
  };
  const child = {
    id: createSafeId<"entity">(),
    name: "Exhibits",
    parentId: folder.id,
    createdBy: null,
  };
  await fixture.scopedDb(async (tx) => {
    for (const row of [folder, child]) {
      await tx.insert(entities).values({ ...row, kind: "folder", workspaceId });
    }
  });
  const document = {
    id: target.id,
    name: "Read fixture row",
    parentId: null,
    createdBy: null,
  };
  const locked = { ...document, id: sibling.id };
  const tree = [document, locked, folder, child];
  const folders = [folder, child].map(({ id }) => ({
    id,
    readOnly: false,
  }));
  return {
    ...fixture,
    folder,
    child,
    document,
    locked,
    tree,
    folders,
    read: async () => await readSelection(fixture),
  };
};

export const withSelection = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedSelection>>) => Promise<void>,
) => {
  await withEntityWorkflow(databaseUrl, async (fixture) => {
    // Read the committed search handoff before a background worker consumes it.
    await withDeferredCommitEffects(
      async () => await run(await seedSelection(fixture)),
      () => false,
    );
  });
};
