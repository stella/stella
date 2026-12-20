import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_SYNC_CONFLICT_REASON,
  SHAREPOINT_WRITE_REFUSAL,
} from "@stll/api-contract/sharepoint";
import { createTestState } from "@stll/test-state";

import {
  auditLogs,
  entities,
  entityVersions,
  organizationSettings,
  SHAREPOINT_PUSH_ATTEMPT_STATUS,
  sharepointFileLinks as links,
  sharepointPushAttempts as attempts,
  sharepointSyncConflicts as conflicts,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";

// This fixture registers hooks for the unlink workflow only.
const testState = createTestState({ file: import.meta.path, config: env });

const seedUnlink = async ({
  workspaceId,
  organizationId,
  userId,
  scopedDb,
  target,
  sibling,
  context,
  before,
  read,
}: EntityWorkflow) => {
  testState.setConfig("FEATURE_SHAREPOINT", true);
  const scope = { organizationId, workspaceId };
  // The rejected local edit is newer than the imported version.
  const imported =
    [...before.versions].find(
      (version) =>
        version.entityId === target.id && version.versionNumber === 1,
    ) ?? panic("Expected original import");
  const linked = ({ id, currentVersionId }: typeof target, itemId: string) => {
    const link = {
      id: createSafeId<"sharepointFileLink">(),
      entityId: id,
      syncedVersionId: id === target.id ? imported.id : null,
      driveId: "b!matterDocuments",
      itemId,
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      syncUserId: userId,
      nextCheckAt: new Date("2040-03-01T10:00:00Z"),
    };
    return {
      link,
      conflict: {
        id: createSafeId<"sharepointSyncConflict">(),
        linkId: link.id,
        entityId: id,
        localVersionId: currentVersionId,
        reason: SHAREPOINT_SYNC_CONFLICT_REASON.remoteLocked,
      },
      attempt: {
        id: createSafeId<"sharepointPushAttempt">(),
        linkId: link.id,
        entityVersionId: currentVersionId,
        status: SHAREPOINT_PUSH_ATTEMPT_STATUS.refused,
        errorCode: SHAREPOINT_WRITE_REFUSAL.remoteLocked,
      },
    };
  };
  // Missing documents fail visibility checks before the link lookup.
  const unlinked = {
    id: createSafeId<"entity">(),
    kind: "document",
    currentVersionId: null,
    readOnly: false,
  } as const;
  const removed = linked(target, "01TARGET");
  const kept = linked(sibling, "01SIBLING");
  const pairs = [removed, kept];
  const eTag = '"{v1},1"';
  const contentHash = "a".repeat(64);
  const urlFor = (itemId: string) =>
    `https://contoso.sharepoint.com/Shared%20Documents/${itemId}.docx`;
  // A later import can identify the document by its version even after unlink.
  const source = {
    kind: "sharepoint",
    driveId: removed.link.driveId,
    itemId: removed.link.itemId,
    webUrl: urlFor(removed.link.itemId),
    eTag,
    contentHash,
  } as const;
  await scopedDb(async (tx) => {
    await tx.insert(entities).values({
      ...unlinked,
      workspaceId,
      name: "Local document",
    });
    await tx.insert(organizationSettings).values({
      id: createSafeId<"organizationSettings">(),
      organizationId,
      sharepointConnectionEnabled: true,
    });
    await tx
      .update(entityVersions)
      .set({ source })
      .where(
        and(
          eq(entityVersions.workspaceId, workspaceId),
          eq(entityVersions.id, imported.id),
        ),
      );
    await tx.insert(links).values(
      pairs.map(({ link }) => ({
        ...scope,
        ...link,
        createdBy: userId,
        webUrl: urlFor(link.itemId),
        remoteEtag: eTag,
        remoteContentHash: contentHash,
      })),
    );
    await tx.insert(attempts).values(
      pairs.map(({ attempt }) => ({
        ...scope,
        ...attempt,
        baseEtag: eTag,
        actorUserId: userId,
      })),
    );
    await tx
      .insert(conflicts)
      .values(pairs.map(({ conflict }) => ({ ...scope, ...conflict, userId })));
  });
  const readState = async () => ({
    ...(await read()),
    ...(await scopedDb(async (tx) => ({
      source: await tx
        .select({ source: entityVersions.source })
        .from(entityVersions)
        .where(
          and(
            eq(entityVersions.workspaceId, workspaceId),
            eq(entityVersions.id, imported.id),
          ),
        ),
      links: new Set(
        await tx
          .select({
            id: links.id,
            entityId: links.entityId,
            syncedVersionId: links.syncedVersionId,
            driveId: links.driveId,
            itemId: links.itemId,
            mode: links.mode,
            syncUserId: links.syncUserId,
            nextCheckAt: links.nextCheckAt,
          })
          .from(links)
          .where(eq(links.workspaceId, workspaceId)),
      ),
      conflicts: new Set(
        await tx
          .select({
            id: conflicts.id,
            linkId: conflicts.linkId,
            entityId: conflicts.entityId,
            localVersionId: conflicts.localVersionId,
            reason: conflicts.reason,
          })
          .from(conflicts)
          .where(eq(conflicts.workspaceId, workspaceId)),
      ),
      attempts: new Set(
        await tx
          .select({
            id: attempts.id,
            linkId: attempts.linkId,
            entityVersionId: attempts.entityVersionId,
            status: attempts.status,
            errorCode: attempts.errorCode,
          })
          .from(attempts)
          .where(eq(attempts.workspaceId, workspaceId)),
      ),
      operations: await tx
        .select({
          operation: sql<string>`${auditLogs.metadata} ->> 'operation'`,
          linkId: sql<string>`${auditLogs.metadata} ->> 'sharepointFileLinkId'`,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.workspaceId, workspaceId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY),
          ),
        ),
    }))),
  });
  const initial = {
    ...before,
    entities: new Set([...before.entities, unlinked]),
    source: [{ source }],
    links: new Set([removed.link, kept.link]),
    conflicts: new Set([removed.conflict, kept.conflict]),
    attempts: new Set([removed.attempt, kept.attempt]),
    operations: [],
  };
  const after = {
    ...initial,
    links: new Set([kept.link]),
    conflicts: new Set([kept.conflict]),
    attempts: new Set([kept.attempt]),
    events: [{ action: AUDIT_ACTION.UPDATE, resourceId: target.id, userId }],
    operations: [
      { operation: "sharepoint_link_removed", linkId: removed.link.id },
    ],
  };
  return {
    context,
    workspaceId,
    entityId: target.id,
    unlinkedId: unlinked.id,
    read: readState,
    before: initial,
    after,
  };
};

export const withSharepointUnlinkWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedUnlink>>) => Promise<void>,
) =>
  await withEntityWorkflow(
    databaseUrl,
    async (fixture) => await run(await seedUnlink(fixture)),
  );
