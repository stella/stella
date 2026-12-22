import { panic, Result } from "better-result";
import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import { transactionAbortError } from "@/api/db/safe-db";
import { entities, workspaces } from "@/api/db/schema";
import {
  collectFileCopySources,
  copyEntities,
  type CopyEntitiesDependencies,
  copyFileObjects,
  CURRENT_VERSION_SELECT,
  ENTITY_SNAPSHOT_COLUMNS,
  type EntitySnapshot,
  type EntityTransfer,
  EVERY_VERSION_SELECT,
  folderSubtreeWhere,
  getFolderSubtree,
  remapFileIds,
  rollbackS3Copies,
  snapshotOfCurrentVersion,
  validateMoveSourceReadLimits,
} from "@/api/handlers/entities/copy-utils";
import { entityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  captureError,
  createErrorCapture,
  detached,
} from "@/api/lib/analytics/capture";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { enqueueDocumentProcessingRun } from "@/api/lib/document-processing-enqueue";
import { handoffCommittedDocumentProcessingRuns } from "@/api/lib/document-processing-handoff";
import { validateEntityRemovalState } from "@/api/lib/entities/entity-removal-state";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  enqueueImageThumbnailOrMarkFailed,
  enqueuePdfDerivativeOrMarkFailed,
} from "@/api/lib/file-derivative-queue";
import {
  abortCopyPublicationTransaction,
  lockCopyPublicationIntentsInTransaction,
  retirePublishedCopyIntentsInTransaction,
} from "@/api/lib/files/copy-organization-files";
import type { deleteOrganizationFilesWithSignal } from "@/api/lib/files/delete-organization-file";
import {
  extractFieldFileRefs,
  type FieldFileRef,
  filterUnreferencedFieldFileRefs,
} from "@/api/lib/files/field-file-refs";
import { deleteS3Objects } from "@/api/lib/files/utils";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { DOCUMENT_TYPE_CLASSIFIER_ROLE } from "@/api/lib/properties/create-schema";
import { broadcastWorkspaceResourceSetUpdated } from "@/api/lib/resource-realtime";
import { syncWorkspaceSearchActivity } from "@/api/lib/search/index-global";
import {
  requestNativeExtractionRuns,
  SEARCH_INDEX_OWNER,
} from "@/api/lib/search/process-extraction";
import { flushEntitySearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

const copyToWorkspaceBodySchema = v.object({
  entityId: resourceIdSchema("entity"),
  targetWorkspaceId: resourceIdSchema("workspace"),
  targetParentId: v.nullable(resourceIdSchema("entity")),
  deleteSource: v.boolean(),
  sourceFieldId: v.optional(resourceIdSchema("field")),
  targetEntityId: v.optional(resourceIdSchema("entity", { usage: "creation" })),
});

type CopyToWorkspaceBody = v.InferOutput<typeof copyToWorkspaceBodySchema>;

type CopyToWorkspaceHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  sourceWorkspaceId: SafeId<"workspace">;
  targetWorkspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  /** Recorder bound to sourceWorkspaceId — for delete events on move. */
  recordSourceAuditEvent: AuditRecorder;
  /** Recorder bound to targetWorkspaceId — for create events on copy. */
  recordTargetAuditEvent: AuditRecorder;
  body: CopyToWorkspaceBody;
  dependencies: CopyToWorkspaceDependencies;
};

export type CopyToWorkspaceDependencies = CopyEntitiesDependencies & {
  copyFileObjects: typeof copyFileObjects;
  deleteCopiedObjects?: typeof deleteOrganizationFilesWithSignal;
  enqueueDocumentProcessingRun: typeof enqueueDocumentProcessingRun;
  enqueueImageThumbnailOrMarkFailed: typeof enqueueImageThumbnailOrMarkFailed;
  enqueuePdfDerivativeOrMarkFailed: typeof enqueuePdfDerivativeOrMarkFailed;
  flushEntitySearchRepairs: typeof flushEntitySearchRepairs;
  syncWorkspaceSearchActivity: typeof syncWorkspaceSearchActivity;
};

const defaultCopyToWorkspaceDependencies = {
  copyFileObjects,
  enqueueDocumentProcessingRun,
  enqueueEntitySearchRepairs,
  enqueueImageThumbnailOrMarkFailed,
  enqueuePdfDerivativeOrMarkFailed,
  flushEntitySearchRepairs,
  requestNativeExtractionRuns,
  syncWorkspaceSearchActivity,
} satisfies CopyToWorkspaceDependencies;

/**
 * Collect all unique property IDs used by source entities.
 */
const collectPropertyIds = (
  sourceEntities: EntitySnapshot[],
): Set<SafeId<"property">> => {
  const propertyIds = new Set<SafeId<"property">>();

  for (const entity of sourceEntities) {
    for (const version of entity.versions) {
      for (const field of version.fields) {
        propertyIds.add(field.propertyId);
      }
    }
  }

  return propertyIds;
};

type ReadSourceEntityOptions = {
  tx: Transaction;
  sourceWorkspaceId: SafeId<"workspace">;
  sourceEntityId: SafeId<"entity">;
  transfer: EntityTransfer;
};

const readSourceEntity = async ({
  tx,
  sourceWorkspaceId,
  sourceEntityId,
  transfer,
}: ReadSourceEntityOptions): Promise<EntitySnapshot | undefined> => {
  const where = {
    id: { eq: sourceEntityId },
    workspaceId: { eq: sourceWorkspaceId },
  } as const;

  if (transfer.type === "move") {
    return await tx.query.entities.findFirst({
      where,
      columns: ENTITY_SNAPSHOT_COLUMNS,
      with: EVERY_VERSION_SELECT,
    });
  }

  const entity = await tx.query.entities.findFirst({
    where,
    columns: ENTITY_SNAPSHOT_COLUMNS,
    with: CURRENT_VERSION_SELECT,
  });
  return entity && snapshotOfCurrentVersion(entity);
};

const readFolderEntities = async ({
  tx,
  sourceWorkspaceId,
  sourceEntityId,
  transfer,
}: ReadSourceEntityOptions): Promise<EntitySnapshot[]> => {
  const where = folderSubtreeWhere({ sourceWorkspaceId, sourceEntityId });

  if (transfer.type === "move") {
    return await tx.query.entities.findMany({
      where,
      columns: ENTITY_SNAPSHOT_COLUMNS,
      with: EVERY_VERSION_SELECT,
      limit: LIMITS.entitiesCount,
    });
  }

  const rows = await tx.query.entities.findMany({
    where,
    columns: ENTITY_SNAPSHOT_COLUMNS,
    with: CURRENT_VERSION_SELECT,
    limit: LIMITS.entitiesCount,
  });
  return rows.map(snapshotOfCurrentVersion);
};

type PropertyMappingRow = {
  id: SafeId<"property">;
  name: string;
  content: { type: string };
  system: boolean;
  role: string | null;
  tool?: { type: string } | undefined;
};

const normalizePropertyName = (name: string): string =>
  name.trim().toLowerCase();

const isClassifierShape = (property: PropertyMappingRow): boolean =>
  property.content.type === "single-select" &&
  property.tool?.type === "ai-model";

const isLegacyClassifier = (property: PropertyMappingRow): boolean =>
  property.role === null &&
  normalizePropertyName(property.name) === "document type" &&
  isClassifierShape(property);

const findClassifierId = (
  properties: readonly PropertyMappingRow[],
): SafeId<"property"> | undefined => {
  const tagged = properties.find(
    (property) => property.role === DOCUMENT_TYPE_CLASSIFIER_ROLE,
  );
  if (tagged) {
    return tagged.id;
  }

  const legacyCandidates = properties.filter(isLegacyClassifier);
  return legacyCandidates.length === 1 ? legacyCandidates[0]?.id : undefined;
};

/**
 * Map source workspace property IDs to the target workspace's. Custom columns
 * match by name+type. The system file property (Documents) holds the document
 * itself and can be named differently per workspace (locale or rename), so it
 * is matched to the target's system file property by its system+file identity;
 * matching it by name would drop the file field and leave the copy with no
 * clickable, typed file.
 */
const buildPropertyIdMap = (
  sourceProperties: readonly PropertyMappingRow[],
  targetProperties: readonly PropertyMappingRow[],
): Map<SafeId<"property">, SafeId<"property">> => {
  const propertyIdMap = new Map<SafeId<"property">, SafeId<"property">>();
  const targetByKey = new Map<string, SafeId<"property">>();
  let targetSystemFileId: SafeId<"property"> | undefined;
  const sourceClassifierId = findClassifierId(sourceProperties);
  const targetClassifierId = findClassifierId(targetProperties);
  for (const prop of targetProperties) {
    if (prop.system && prop.content.type === "file") {
      targetSystemFileId = prop.id;
    }
    targetByKey.set(`${prop.name}:${prop.content.type}`, prop.id);
  }
  if (targetSystemFileId === undefined) {
    // Every workspace is created with a system file property (see
    // workspaces/create.ts); a target missing it is a structural invariant
    // violation, not an input to silently drop the document's file field for.
    panic("Target workspace is missing its system file property");
  }
  for (const sourceProp of sourceProperties) {
    if (sourceProp.system && sourceProp.content.type === "file") {
      propertyIdMap.set(sourceProp.id, targetSystemFileId);
      continue;
    }
    if (sourceProp.id === sourceClassifierId) {
      if (targetClassifierId !== undefined) {
        propertyIdMap.set(sourceProp.id, targetClassifierId);
      }
      continue;
    }
    if (isLegacyClassifier(sourceProp)) {
      continue;
    }
    const targetId = targetByKey.get(
      `${sourceProp.name}:${sourceProp.content.type}`,
    );
    if (targetId) {
      propertyIdMap.set(sourceProp.id, targetId);
    }
  }
  return propertyIdMap;
};

/**
 * Remap property IDs in entity snapshots for cross-workspace copy.
 * Properties are workspace-scoped, so we match by name+type and remap
 * to the target workspace's property IDs. Fields with no matching
 * property in the target workspace are dropped.
 */
const remapPropertyIds = (
  sourceEntities: EntitySnapshot[],
  propertyIdMap: Map<SafeId<"property">, SafeId<"property">>,
): EntitySnapshot[] =>
  sourceEntities.map((entity) => ({
    ...entity,
    versions: entity.versions.map((version) => ({
      ...version,
      fields: version.fields.flatMap((field) => {
        const targetPropertyId = propertyIdMap.get(field.propertyId);
        if (!targetPropertyId) {
          // Property not available in target workspace; drop this field
          return [];
        }
        return [{ ...field, propertyId: targetPropertyId }];
      }),
    })),
  }));

type CleanupMovedSourceFilesOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  sourceWorkspaceId: SafeId<"workspace">;
  sourceEntityId: SafeId<"entity">;
  sourceFileRefs: FieldFileRef[];
};

const cleanupMovedSourceFiles = async ({
  safeDb,
  organizationId,
  sourceWorkspaceId,
  sourceEntityId,
  sourceFileRefs,
}: CleanupMovedSourceFilesOptions): Promise<void> => {
  if (sourceFileRefs.length === 0) {
    return;
  }

  const unreferencedSourceFileRefsResult = await safeDb(
    async (tx) =>
      await filterUnreferencedFieldFileRefs({
        tx,
        workspaceId: sourceWorkspaceId,
        fileRows: sourceFileRefs,
      }),
  );

  if (Result.isError(unreferencedSourceFileRefsResult)) {
    captureError(
      unreferencedSourceFileRefsResult.error,
      handlerErrorContext(
        "entities.cleanupMovedSourceFiles.unreferencedSourceFileRefsResult_error",
        {
          operation: "move-cleanup",
          sourceWorkspaceId,
          sourceEntityId,
        },
      ),
    );
    return;
  }

  const deleteResult = await deleteS3Objects({
    fileRows: unreferencedSourceFileRefsResult.value,
    organizationId,
    workspaceId: sourceWorkspaceId,
  });

  if (Result.isError(deleteResult)) {
    captureError(
      deleteResult.error,
      handlerErrorContext(
        "entities.cleanupMovedSourceFiles.deleteResult_error",
        {
          operation: "move-cleanup",
          sourceWorkspaceId,
          sourceEntityId,
        },
      ),
    );
  }
};

type FindCopyReplayOptions = Pick<
  CopyToWorkspaceHandlerProps,
  "safeDb" | "targetWorkspaceId" | "userId"
> & {
  sourceEntityId: SafeId<"entity">;
  targetEntityId: SafeId<"entity">;
  /** The source field to report, and the column its value lands in. */
  mappedField:
    | { sourceFieldId: SafeId<"field">; propertyId: SafeId<"property"> }
    | undefined;
};

/** The answer of an earlier copy the caller made under the same target id. */
const findCopyReplay = async ({
  safeDb,
  targetWorkspaceId,
  userId,
  sourceEntityId,
  targetEntityId,
  mappedField,
}: FindCopyReplayOptions) =>
  await safeDb(async (tx) => {
    const copy = await tx.query.entities.findFirst({
      where: {
        id: { eq: targetEntityId },
        workspaceId: { eq: targetWorkspaceId },
        createdBy: { eq: userId },
        duplicateSourceEntityId: { eq: sourceEntityId },
      },
      columns: { id: true },
      with: {
        currentVersion: {
          columns: { id: true },
          with: {
            fields: {
              columns: { id: true, propertyId: true },
              orderBy: { id: "asc" },
              limit: LIMITS.propertiesCount,
            },
          },
        },
      },
    });
    if (!copy) {
      return null;
    }
    const subtree = await tx.query.entities.findMany({
      where: folderSubtreeWhere({
        sourceWorkspaceId: targetWorkspaceId,
        sourceEntityId: targetEntityId,
      }),
      columns: { id: true },
      orderBy: { id: "asc" },
      limit: LIMITS.entitiesCount,
    });
    const field =
      mappedField &&
      copy.currentVersion?.fields.find(
        ({ propertyId }) => propertyId === mappedField.propertyId,
      );
    return {
      entityId: copy.id,
      entityIds: [
        copy.id,
        ...subtree.map(({ id }) => id).filter((id) => id !== copy.id),
      ],
      field:
        mappedField && field
          ? {
              sourceEntityId,
              sourceFieldId: mappedField.sourceFieldId,
              entityId: copy.id,
              fieldId: field.id,
            }
          : null,
    };
  });

const copyToWorkspaceHandler = async function* ({
  safeDb,
  organizationId,
  sourceWorkspaceId,
  targetWorkspaceId,
  userId,
  recordSourceAuditEvent,
  recordTargetAuditEvent,
  body: {
    entityId: sourceEntityId,
    targetParentId,
    deleteSource,
    sourceFieldId,
    targetEntityId,
  },
  dependencies,
}: CopyToWorkspaceHandlerProps) {
  if (deleteSource && targetEntityId !== undefined) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "copy_target_id_unsupported",
        message: "targetEntityId applies to copies only.",
        hint: "Omit targetEntityId when deleteSource is true.",
      }),
    );
  }
  // One reading of the operation for the whole handler: `deleteSource` still
  // drives the deletion and its audit rows, while the transfer decides what
  // the target versions are.
  const transfer = (
    deleteSource ? { type: "move" } : { type: "copy" }
  ) satisfies EntityTransfer;

  // Fetch source entity
  const source = yield* Result.await(
    safeDb(
      async (tx) =>
        await readSourceEntity({
          tx,
          sourceWorkspaceId,
          sourceEntityId,
          transfer,
        }),
    ),
  );

  if (!source) {
    return Result.err(
      new HandlerError({ status: 404, message: "Entity not found" }),
    );
  }

  if (deleteSource && source.readOnly) {
    return Result.err(
      new HandlerError({
        status: 409,
        message: "Cannot move read-only entity",
      }),
    );
  }

  // Get subtree for folders
  let sourceEntities: EntitySnapshot[] = [source];
  if (source.kind === "folder") {
    const folderEntities = yield* Result.await(
      safeDb(
        async (tx) =>
          await readFolderEntities({
            tx,
            sourceWorkspaceId,
            sourceEntityId,
            transfer,
          }),
      ),
    );

    const subtree = getFolderSubtree(folderEntities, sourceEntityId);
    if (!subtree) {
      return Result.err(
        new HandlerError({ status: 404, message: "Entity not found" }),
      );
    }

    // For move operations, check if any entity in the subtree is read-only
    if (deleteSource) {
      const readOnlyEntity = subtree.find((e) => e.readOnly);
      if (readOnlyEntity) {
        return Result.err(
          new HandlerError({
            status: 409,
            message: "Cannot move folder containing read-only entities",
          }),
        );
      }
    }

    sourceEntities = subtree;
  }

  if (
    targetEntityId !== undefined &&
    sourceFieldId !== undefined &&
    source.kind === "folder"
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "copy_target_id_unsupported",
        message: "sourceFieldId with targetEntityId needs a single document.",
        hint: "Omit sourceFieldId when copying a folder with targetEntityId.",
      }),
    );
  }

  if (transfer.type === "move") {
    const preflight = yield* Result.await(
      safeDb(async (tx) => {
        const removal = await validateEntityRemovalState({
          tx,
          workspaceId: sourceWorkspaceId,
          entityIds: sourceEntities.map(({ id }) => id),
          operation: "move",
          now: new Date(),
        });
        if (Result.isError(removal)) {
          return removal;
        }
        return await validateMoveSourceReadLimits({
          tx,
          sourceWorkspaceId,
          sourceSnapshot: sourceEntities,
        });
      }),
    );
    if (Result.isError(preflight)) {
      return preflight;
    }
  }

  // Build property map before copying S3 objects. Fields whose
  // properties do not exist in the target workspace are dropped, so
  // their files must not be copied either.
  const requiredPropertyIds = collectPropertyIds(sourceEntities);
  let propertyIdMap = new Map<SafeId<"property">, SafeId<"property">>();

  if (requiredPropertyIds.size > 0) {
    const properties = yield* Result.await(
      safeDb(async (tx) => {
        const [sourceProperties, targetProperties] = await Promise.all([
          tx.query.properties.findMany({
            where: { workspaceId: { eq: sourceWorkspaceId } },
            columns: {
              id: true,
              name: true,
              content: true,
              system: true,
              role: true,
              tool: true,
            },
            limit: LIMITS.propertiesCount,
          }),
          tx.query.properties.findMany({
            where: { workspaceId: { eq: targetWorkspaceId } },
            columns: {
              id: true,
              name: true,
              content: true,
              system: true,
              role: true,
              tool: true,
            },
            limit: LIMITS.propertiesCount,
          }),
        ]);

        return { sourceProperties, targetProperties };
      }),
    );

    propertyIdMap = buildPropertyIdMap(
      properties.sourceProperties,
      properties.targetProperties,
    );
  }

  const propertyRemappedEntities = remapPropertyIds(
    sourceEntities,
    propertyIdMap,
  );
  const mappedProperty = propertyRemappedEntities
    .find(({ id }) => id === sourceEntityId)
    ?.versions.flatMap(({ fields }) => fields)
    .find(({ id }) => id === sourceFieldId);
  const readReplay =
    targetEntityId === undefined
      ? undefined
      : async () =>
          await findCopyReplay({
            safeDb,
            targetWorkspaceId,
            userId,
            sourceEntityId,
            targetEntityId,
            mappedField: mappedProperty && {
              sourceFieldId: mappedProperty.id,
              propertyId: mappedProperty.propertyId,
            },
          });
  if (readReplay !== undefined) {
    const replayed = yield* Result.await(readReplay());
    if (replayed !== null) {
      return Result.ok(replayed);
    }
  }

  // Every version the move carries leaves its objects behind, so the cleanup
  // considers all of them, not just the ones the document currently shows.
  const sourceFileRefs = sourceEntities.flatMap((entity) =>
    entity.versions.flatMap((version) =>
      version.fields.flatMap((field) => extractFieldFileRefs(field.content)),
    ),
  );

  // Collect file objects for S3 copy after property remapping, so
  // files from dropped fields do not leave orphaned target objects.
  const fileCopySources = collectFileCopySources({
    sourceEntities: propertyRemappedEntities,
    organizationId,
    sourceWorkspaceId,
  });

  // S3 copy phase: copy all files before DB transaction
  const copiedS3Keys: string[] = [];
  const fileMappings = await dependencies.copyFileObjects({
    sources: fileCopySources,
    organizationId,
    targetWorkspaceId,
    copiedS3Keys,
  });
  if (Result.isError(fileMappings)) {
    await rollbackS3Copies(copiedS3Keys, dependencies.deleteCopiedObjects);
    captureError(
      fileMappings.error,
      handlerErrorContext(
        "entities.copyToWorkspaceHandler.fileMappings_error",
        {
          sourceWorkspaceId,
          targetWorkspaceId,
          sourceEntityId,
        },
      ),
    );
    return Result.err(
      new HandlerError({ status: 500, message: "Failed to copy files" }),
    );
  }

  // Remap file IDs in source entities to reference the new S3 copies
  const remappedEntities = remapFileIds(
    propertyRemappedEntities,
    fileMappings.value,
  );

  // DB transaction phase: copy (and delete for moves) in a single transaction
  // to ensure atomicity — either both succeed or neither does.
  const sourceEntityIds = sourceEntities.map((e) => e.id);
  const txResultResult = await safeDb(async (tx) => {
    const copyCleanupIntentIds = fileMappings.value.flatMap(
      ({ cleanupIntentIds }) => cleanupIntentIds,
    );
    abortCopyPublicationTransaction(
      await lockCopyPublicationIntentsInTransaction({
        intentIds: copyCleanupIntentIds,
        organizationId,
        tx,
        workspaceIds: [targetWorkspaceId],
        workspaceMode: "update",
      }),
    );
    if (deleteSource) {
      const hold = await requireNoHold({
        tx,
        organizationId,
        target: { type: "entities", entityIds: sourceEntityIds },
      });
      if (hold.isErr()) {
        return Result.err(hold.error);
      }
    }
    const copyResult = await copyEntities({
      organizationId,
      tx,
      targetWorkspaceId,
      targetParentId,
      userId,
      recordAuditEvent: recordTargetAuditEvent,
      sourceEntityId,
      sourceEntities: remappedEntities,
      targetRootEntityId: targetEntityId,
      sourceWorkspaceId,
      propertyIds: propertyIdMap,
      transfer: deleteSource
        ? { type: "move", sourceWorkspaceId, sourceSnapshot: sourceEntities }
        : { type: "copy" },
      fieldMapping:
        sourceFieldId === undefined
          ? { type: "omit" }
          : { type: "single", sourceFieldId },
      dependencies,
    });
    // Rejected before its first write, so returning commits nothing.
    if (Result.isError(copyResult)) {
      return copyResult;
    }
    abortCopyPublicationTransaction(
      await retirePublishedCopyIntentsInTransaction({
        intentIds: copyCleanupIntentIds,
        organizationId,
        tx,
        workspaceIds: [targetWorkspaceId],
      }),
    );

    // For move operations, delete source entities in the same transaction.
    if (deleteSource) {
      // The whole moved subtree goes in one statement. Ordering the deletes
      // bought nothing: `entities.parent_id` is ON DELETE SET NULL, so no
      // child is ever left referencing a removed parent, and every child is
      // in this set anyway. Versions and fields still cascade.
      await tx.delete(entities).where(inArray(entities.id, sourceEntityIds));

      await tx
        .update(workspaces)
        .set({ lastActivityAt: new Date() })
        .where(eq(workspaces.id, sourceWorkspaceId));

      await recordSourceAuditEvent(
        tx,
        copyResult.value.copiedEntities.map((entity) => ({
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: entity.sourceId,
          changes: {
            deleted: {
              old: { kind: entity.kind, name: entity.name },
              new: { movedToWorkspaceId: targetWorkspaceId },
            },
          },
        })),
      );
    }

    return copyResult;
  });

  // An aborted copy leaves no rows in the target and no deletions in the
  // source, so every object copied for it is an orphan and the whole set
  // goes back.
  const copied = txResultResult
    .mapError(transactionAbortError)
    .andThen((copyResult) => copyResult);
  if (Result.isError(copied)) {
    const failure = LegalHoldActiveError.is(copied.error)
      ? legalHoldRefusal(copied.error)
      : copied.error;
    if (readReplay !== undefined) {
      const replayed = await readReplay();
      if (Result.isError(replayed)) {
        // Whether the copy committed is unknown, so its objects stay for the
        // cleanup intents, which know when nothing references them.
        return Result.err(failure);
      }
      if (replayed.value !== null) {
        return Result.ok(replayed.value);
      }
    }
    await rollbackS3Copies(copiedS3Keys, dependencies.deleteCopiedObjects);
    return Result.err(failure);
  }

  const txResult = copied.value;

  if (deleteSource) {
    await cleanupMovedSourceFiles({
      safeDb,
      organizationId,
      sourceWorkspaceId,
      sourceEntityId,
      sourceFileRefs,
    });
  }

  // Acceleration only: the marks are already committed, and the standing
  // drain repairs whatever a lost flush leaves behind.
  afterCommit(() => {
    detached(
      async () =>
        dependencies
          .flushEntitySearchRepairs([
            ...txResult.entityIdsBySearchIndexOwner[
              SEARCH_INDEX_OWNER.searchMark
            ],
            ...txResult.entityIdsBySearchIndexOwner[
              SEARCH_INDEX_OWNER.durableExtraction
            ],
          ])
          .catch(
            createErrorCapture(handlerErrorContext("entityCopy.flushSearch")),
          ),
      "entities-copy.flush-entity-search-repairs",
    );
  });

  // Acceleration only: each run already committed with its copied source.
  detached(
    async () =>
      handoffCommittedDocumentProcessingRuns({
        enqueue: dependencies.enqueueDocumentProcessingRun,
        runIds: txResult.nativeExtractionRunIds,
      }).catch(
        createErrorCapture(
          handlerErrorContext(
            "copyToWorkspaceHandler.handoffCommittedDocumentProcessingRuns",
          ),
        ),
      ),
    "entities-copy.handoff-committed-document-processing-runs",
  );

  // Enqueue PDF derivative generation for copied file fields
  for (const fileField of txResult.fileFields) {
    afterCommit(() => {
      detached(
        async () =>
          dependencies
            .enqueuePdfDerivativeOrMarkFailed({
              entityId: fileField.entityId,
              fieldId: fileField.fieldId,
              mimeType: fileField.mimeType,
              encrypted: fileField.encrypted,
              organizationId,
              userId,
              workspaceId: targetWorkspaceId,
            })
            .catch(
              createErrorCapture(
                handlerErrorContext("entityCopy.enqueuePdfDerivative"),
              ),
            ),
        "entities-copy.enqueue-pdf-derivative-or-mark-failed",
      );
    });
    afterCommit(() => {
      detached(
        async () =>
          dependencies
            .enqueueImageThumbnailOrMarkFailed({
              entityId: fileField.entityId,
              fieldId: fileField.fieldId,
              mimeType: fileField.mimeType,
              encrypted: fileField.encrypted,
              organizationId,
              userId,
              workspaceId: targetWorkspaceId,
            })
            .catch(
              createErrorCapture(
                handlerErrorContext("entityCopy.enqueueThumbnail"),
              ),
            ),
        "entities-copy.enqueue-image-thumbnail-or-mark-failed",
      );
    });
  }

  // Sync search indexes
  afterCommit(() => {
    detached(
      async () =>
        dependencies
          .syncWorkspaceSearchActivity(targetWorkspaceId)
          .catch(
            createErrorCapture(
              handlerErrorContext("entityCopy.syncTargetSearch"),
            ),
          ),
      "entities-copy.sync-workspace-search-activity",
    );
    if (deleteSource) {
      detached(
        async () =>
          dependencies
            .syncWorkspaceSearchActivity(sourceWorkspaceId)
            .catch(
              createErrorCapture(
                handlerErrorContext("entityCopy.syncSourceSearch"),
              ),
            ),
        "entities-copy.sync-workspace-search-activity",
      );
    }
  });

  // The source workspace event comes from the `realtime` config. This explicit
  // event reaches clients connected to the distinct target workspace.
  broadcastWorkspaceResourceSetUpdated(targetWorkspaceId, RESOURCE_TYPE.ENTITY);

  return Result.ok({
    entityId: txResult.entityId,
    entityIds: txResult.copiedEntities.map(({ entityId }) => entityId),
    field: txResult.copiedField,
  });
};

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Copies stored content and returns operation metadata rather than file bytes.",
  },
  description:
    "Copy a document or folder subtree into another matter, or move it with " +
    "deleteSource, which permanently deletes the source documents and their " +
    "no-longer-referenced files. A copy starts a new version history; a move " +
    "carries the existing one across, so every printed reference keeps " +
    "resolving. Fields whose property has no counterpart in the target matter " +
    "are dropped rather than remapped, so a move can lose column values; " +
    "read-only entities are refused. Send your own targetEntityId with a copy " +
    "to repeat it safely: a repeat returns the first copy.",
  permissions: { entity: ["create", "delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  body: copyToWorkspaceBodySchema,
} satisfies WorkspaceHandlerConfig;

export const createCopyToWorkspace = (
  dependencies: CopyToWorkspaceDependencies = defaultCopyToWorkspaceDependencies,
) =>
  createSafeHandler(
    config,
    async function* ({
      safeDb,
      session,
      user,
      body,
      workspaceId: sourceWorkspaceId,
      getWorkspaceAccess,
      recordAuditEvent,
      createAuditRecorder,
    }) {
      const { targetWorkspaceId } = body;

      if (sourceWorkspaceId === targetWorkspaceId) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Cannot copy to the same workspace; use duplicate instead",
          }),
        );
      }

      // Validate access to target workspace
      const targetWorkspace = yield* Result.await(
        Result.tryPromise(
          async () => await getWorkspaceAccess(targetWorkspaceId),
        ),
      );
      if (!workspaceAcceptsWrites(targetWorkspace?.status)) {
        return Result.err(
          new HandlerError({
            status: 404,
            message: "Target workspace not found",
          }),
        );
      }

      return yield* copyToWorkspaceHandler({
        safeDb,
        organizationId: session.activeOrganizationId,
        sourceWorkspaceId,
        targetWorkspaceId,
        userId: user.id,
        // ctx.workspaceId === sourceWorkspaceId (validated path param),
        // so the default-bound recorder writes to the source workspace.
        recordSourceAuditEvent: recordAuditEvent,
        recordTargetAuditEvent: createAuditRecorder({
          workspaceId: targetWorkspaceId,
        }),
        body,
        dependencies,
      });
    },
  );

const copyToWorkspace = createCopyToWorkspace();

export default copyToWorkspace;
