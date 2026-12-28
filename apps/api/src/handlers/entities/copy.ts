import { panic, Result } from "better-result";
import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import type { Transaction } from "@/api/db/root";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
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
  isEntityCopyStored,
  type MovedSavedText,
  remapFileIds,
  rollbackS3Copies,
  selectTransferableEntries,
  snapshotOfCurrentVersion,
  validateCopyTarget,
  validateMoveSourceReadLimits,
} from "@/api/handlers/entities/copy-utils";
import { canRecoverDrafts } from "@/api/handlers/entities/recovery-drafts/eligible";
import {
  readRetainedRecoveryDrafts,
  recoveryDraftFileSources,
} from "@/api/handlers/entities/recovery-drafts/transfer";
import { refuseDroppedTaskLinks } from "@/api/handlers/entities/task-links-refusal";
import {
  recoveryDraftWithoutColumn,
  refuseUnsavedText,
} from "@/api/handlers/entities/unsaved-text-refusal";
import { entityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { captureError } from "@/api/lib/analytics/capture";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { enqueueDocumentProcessingRun } from "@/api/lib/document-processing-enqueue";
import { handoffDocumentProcessingRunsAfterCommit } from "@/api/lib/document-processing-handoff";
import { validateEntityRemovalState } from "@/api/lib/entities/entity-removal-state";
import { readUnsavedText } from "@/api/lib/entities/unsaved-text";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  enqueueImageThumbnailOrMarkFailed,
  enqueuePdfDerivativeOrMarkFailed,
  startFileDerivativeAfterCommit,
} from "@/api/lib/file-derivative-queue";
import { commitFileCopy } from "@/api/lib/files/commit-file-copy";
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
import { readSavedFolioCollabRoomsOfDocuments } from "@/api/lib/folio-collab-rooms";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { DOCUMENT_TYPE_CLASSIFIER_ROLE } from "@/api/lib/properties/create-schema";
import { broadcastWorkspaceResourceSetUpdated } from "@/api/lib/resource-realtime";
import {
  requestNativeExtractionRuns,
  SEARCH_INDEX_OWNER,
} from "@/api/lib/search/process-extraction";
import {
  flushEntitySearchRepairs,
  flushSearchRepairsAfterCommit,
  flushWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-flush";
import {
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-queue";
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
  confirmedTaskLinks: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(0)),
  ),
});

type CopyToWorkspaceBody = v.InferOutput<typeof copyToWorkspaceBodySchema>;

type CopyToWorkspaceHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  sourceWorkspaceId: SafeId<"workspace">;
  targetWorkspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  mayRecoverDrafts: boolean;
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
  flushWorkspaceSearchRepairs: typeof flushWorkspaceSearchRepairs;
};

const defaultCopyToWorkspaceDependencies = {
  copyFileObjects,
  enqueueDocumentProcessingRun,
  enqueueEntitySearchRepairs,
  enqueueImageThumbnailOrMarkFailed,
  enqueuePdfDerivativeOrMarkFailed,
  enqueueWorkspaceSearchRepairs,
  flushEntitySearchRepairs,
  flushWorkspaceSearchRepairs,
  requestNativeExtractionRuns,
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

type CheckMoveSourceOptions = Pick<
  CopyToWorkspaceHandlerProps,
  "safeDb" | "organizationId" | "userId" | "sourceWorkspaceId"
> & { sourceEntities: EntitySnapshot[] };

/**
 * Whether the documents may move, asked before any file is copied, and what is
 * stored beside their versions. The move asks again under its locks.
 */
const checkMoveSource = async ({
  safeDb,
  organizationId,
  userId,
  sourceWorkspaceId,
  sourceEntities,
}: CheckMoveSourceOptions): Promise<
  Result<Omit<MovedSavedText, "files">, SafeDbError | HandlerError>
> => {
  const entityIds = sourceEntities.map(({ id }) => id);
  // A shared edit's stored state is compared with its version outside the
  // transaction; the move's own locks then hold it to what was read here.
  const savedRooms = await readSavedFolioCollabRoomsOfDocuments({
    safeDb,
    organizationId,
    workspaceId: sourceWorkspaceId,
    entityIds,
  });
  if (Result.isError(savedRooms)) {
    return Result.err(savedRooms.error);
  }
  const checked = await safeDb(async (tx) => {
    const documents = { tx, workspaceId: sourceWorkspaceId, entityIds };
    const removal = await validateEntityRemovalState({
      ...documents,
      operation: "move",
      now: new Date(),
    });
    if (Result.isError(removal)) {
      return Result.err(removal.error);
    }
    const unsaved = await readUnsavedText({
      ...documents,
      organizationId,
      userId,
      savedRooms: savedRooms.value,
    });
    if (unsaved !== null) {
      return Result.err(refuseUnsavedText(unsaved, sourceWorkspaceId));
    }
    const limits = await validateMoveSourceReadLimits({
      tx,
      sourceWorkspaceId,
      sourceSnapshot: sourceEntities,
    });
    return Result.isError(limits)
      ? Result.err(limits.error)
      : Result.ok(await readRetainedRecoveryDrafts(documents));
  });
  if (Result.isError(checked)) {
    return Result.err(checked.error);
  }
  return Result.isError(checked.value)
    ? Result.err(checked.value.error)
    : Result.ok({
        savedRooms: savedRooms.value,
        recoveryDrafts: checked.value.value,
      });
};

type RefuseColumnlessDraftOptions = Pick<MovedSavedText, "recoveryDrafts"> & {
  propertyIdMap: ReadonlyMap<SafeId<"property">, SafeId<"property">>;
  sourceEntities: EntitySnapshot[];
  mayRecoverDrafts: boolean;
};

/** The refusal of a draft whose column the target matter does not have. */
const refuseColumnlessDraft = ({
  recoveryDrafts,
  propertyIdMap,
  sourceEntities,
  mayRecoverDrafts,
}: RefuseColumnlessDraftOptions): HandlerError | null => {
  const draft = recoveryDrafts.find(
    ({ propertyId }) => !propertyIdMap.has(propertyId),
  );
  if (draft === undefined) {
    return null;
  }
  const { entityId, columnName } = draft;
  return recoveryDraftWithoutColumn({
    entityId,
    documentName:
      sourceEntities.find(({ id }) => id === entityId)?.name ??
      panic("A draft's document is not part of the move"),
    columnName,
    mayRecoverDrafts,
  });
};

type RefuseBeforeCopyingOptions = RefuseColumnlessDraftOptions &
  Pick<
    CopyToWorkspaceHandlerProps,
    "safeDb" | "organizationId" | "sourceWorkspaceId" | "targetWorkspaceId"
  > & {
    targetParentId: SafeId<"entity"> | null;
    transfer: EntityTransfer;
    confirmedTaskLinks: number | undefined;
  };

/** What still keeps the documents from moving once their columns are mapped. */
const refuseBeforeCopying = async ({
  safeDb,
  organizationId,
  sourceWorkspaceId,
  targetWorkspaceId,
  targetParentId,
  transfer,
  confirmedTaskLinks,
  ...drafts
}: RefuseBeforeCopyingOptions): Promise<
  Result<HandlerError | null, SafeDbError>
> => {
  if (transfer.type === "copy") {
    return Result.ok(null);
  }
  const columnless = refuseColumnlessDraft(drafts);
  if (columnless !== null) {
    return Result.ok(columnless);
  }
  const entityIds = drafts.sourceEntities.map(({ id }) => id);
  return await safeDb(async (tx) => {
    const hold = await requireNoHold({
      tx,
      organizationId,
      target: { type: "entities", entityIds },
    });
    if (hold.isErr()) {
      return legalHoldRefusal(hold.error);
    }
    const target = await validateCopyTarget({
      tx,
      copyCount: drafts.sourceEntities.length,
      sourceWorkspaceId,
      targetParentId,
      targetWorkspaceId,
    });
    if (Result.isError(target)) {
      return target.error;
    }
    // Asked last, so nobody confirms a move that is refused anyway.
    return await refuseDroppedTaskLinks({
      tx,
      workspaceId: sourceWorkspaceId,
      entityIds,
      confirmedTaskLinks,
    });
  });
};

const copyToWorkspaceHandler = async function* ({
  safeDb,
  organizationId,
  sourceWorkspaceId,
  targetWorkspaceId,
  userId,
  mayRecoverDrafts,
  recordSourceAuditEvent,
  recordTargetAuditEvent,
  body: {
    entityId: sourceEntityId,
    targetParentId,
    deleteSource,
    sourceFieldId,
    targetEntityId,
    confirmedTaskLinks,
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

  sourceEntities = yield* selectTransferableEntries({
    sourceEntities,
    sourceEntityId,
    transfer,
  });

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

  const savedText =
    transfer.type === "move"
      ? yield* Result.await(
          checkMoveSource({
            safeDb,
            organizationId,
            userId,
            sourceWorkspaceId,
            sourceEntities,
          }),
        )
      : { savedRooms: [], recoveryDrafts: [] };

  // Build property map before copying S3 objects. Fields whose
  // properties do not exist in the target workspace are dropped, so
  // their files must not be copied either.
  const { recoveryDrafts } = savedText;
  const requiredPropertyIds = collectPropertyIds(sourceEntities).union(
    new Set(recoveryDrafts.map(({ propertyId }) => propertyId)),
  );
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

  const refusal = yield* Result.await(
    refuseBeforeCopying({
      safeDb,
      organizationId,
      sourceWorkspaceId,
      targetWorkspaceId,
      targetParentId,
      transfer,
      confirmedTaskLinks,
      recoveryDrafts,
      propertyIdMap,
      sourceEntities,
      mayRecoverDrafts,
    }),
  );
  if (refusal !== null) {
    return Result.err(refusal);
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
    sources: [
      ...fileCopySources,
      ...recoveryDraftFileSources({
        recoveryDrafts,
        organizationId,
        workspaceId: sourceWorkspaceId,
      }),
    ],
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
  const copied = await commitFileCopy(
    async (tx) => {
      const copyCleanupIntentIds = fileMappings.value.flatMap(
        ({ cleanupIntentIds }) => cleanupIntentIds,
      );
      abortCopyPublicationTransaction(
        await lockCopyPublicationIntentsInTransaction({
          intentIds: copyCleanupIntentIds,
          organizationId,
          tx,
          workspaceIds: [targetWorkspaceId],
          ...(deleteSource
            ? {
                sourceWorkspaceIds: [sourceWorkspaceId],
                workspaceMode: "no key update",
              }
            : { workspaceMode: "update" }),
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
          ? {
              type: "move",
              sourceWorkspaceId,
              sourceSnapshot: sourceEntities,
              savedText: { ...savedText, files: fileMappings.value },
              confirmedTaskLinks,
            }
          : { type: "copy" },
        fieldMapping:
          sourceFieldId === undefined
            ? { type: "omit" }
            : { type: "single", sourceFieldId },
        dependencies,
      });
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
    },
    {
      safeDb,
      isStored: async (tx, copy) => await isEntityCopyStored(tx, copy),
      deleteCopiedFiles: async () => {
        await rollbackS3Copies(copiedS3Keys, dependencies.deleteCopiedObjects);
      },
    },
  );
  if (Result.isError(copied)) {
    // Another request may have made the copy under this target id.
    const replayed = await readReplay?.();
    if (replayed?.isOk() && replayed.value !== null) {
      return Result.ok(replayed.value);
    }
    return Result.err(
      LegalHoldActiveError.is(copied.error)
        ? legalHoldRefusal(copied.error)
        : copied.error,
    );
  }

  const txResult = copied.value;

  flushSearchRepairsAfterCommit({
    flush: dependencies.flushWorkspaceSearchRepairs,
    ids: txResult.markedWorkspaceIds,
    context: handlerErrorContext("entityCopy.flushMatterSearch"),
  });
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
  flushSearchRepairsAfterCommit({
    flush: dependencies.flushEntitySearchRepairs,
    ids: [
      ...txResult.entityIdsBySearchIndexOwner[SEARCH_INDEX_OWNER.searchMark],
      ...txResult.entityIdsBySearchIndexOwner[
        SEARCH_INDEX_OWNER.durableExtraction
      ],
    ],
    context: handlerErrorContext("entityCopy.flushSearch"),
  });

  handoffDocumentProcessingRunsAfterCommit({
    enqueue: dependencies.enqueueDocumentProcessingRun,
    runIds: txResult.nativeExtractionRunIds,
    context: handlerErrorContext(
      "copyToWorkspaceHandler.handoffCommittedDocumentProcessingRuns",
    ),
  });

  for (const fileField of txResult.fileFields) {
    const file = {
      ...fileField,
      organizationId,
      userId,
      workspaceId: targetWorkspaceId,
    };
    startFileDerivativeAfterCommit({
      enqueue: dependencies.enqueuePdfDerivativeOrMarkFailed,
      file,
      context: handlerErrorContext("entityCopy.enqueuePdfDerivative"),
    });
    startFileDerivativeAfterCommit({
      enqueue: dependencies.enqueueImageThumbnailOrMarkFailed,
      file,
      context: handlerErrorContext("entityCopy.enqueueThumbnail"),
    });
  }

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
    "read-only entities are refused, and so is a move while an edit holds " +
    "text that is in no version: nothing moves, and the answer names the " +
    "document. A move also removes the links between its items and tasks: it " +
    "is refused with their number until you repeat it with that number as " +
    "confirmedTaskLinks. Send your own targetEntityId with a copy " +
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
      memberRole,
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
            code: "not_found",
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
        mayRecoverDrafts: canRecoverDrafts(memberRole),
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
