import { panic, Result } from "better-result";
import { inArray } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { TransferLeftOut } from "@stll/api-contract/handler-refusal";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import type { Transaction } from "@/api/db/root";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import { entities } from "@/api/db/schema";
import {
  answerFailedCopy,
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
import {
  carriesValue,
  type DroppedColumns,
  NOTHING_DROPPED,
  readDroppedColumns,
} from "@/api/handlers/entities/dropped-columns";
import { canRecoverDrafts } from "@/api/handlers/entities/recovery-drafts/eligible";
import {
  readRetainedRecoveryDrafts,
  recoveryDraftFileSources,
} from "@/api/handlers/entities/recovery-drafts/transfer";
import {
  refuseDroppedFiles,
  refuseTransferLosses,
} from "@/api/handlers/entities/transfer-losses-refusal";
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
import { lockTransferTargetColumns } from "@/api/lib/db/aggregate-lock";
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
import { touchMatterActivity } from "@/api/lib/workspaces/matter-activity";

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
  confirmedDroppedColumns: v.optional(v.pipe(v.string(), v.maxLength(64))),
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

/** The columns that hold a value in any version of the documents. */
const collectValuedPropertyIds = (
  sourceEntities: readonly EntitySnapshot[],
): Set<SafeId<"property">> =>
  new Set(
    sourceEntities
      .flatMap(({ versions }) => versions.flatMap(({ fields }) => fields))
      .filter(({ content }) => carriesValue(content))
      .map(({ propertyId }) => propertyId),
  );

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

type TransferColumns = {
  sourceProperties: readonly PropertyMappingRow[];
  targetProperties: readonly PropertyMappingRow[];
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
 *
 * A cell holds one value, so a target column serves one source column. Columns
 * of one name are paired in their own order. Where the target has fewer of
 * them, the columns with values come first and the rest stay without a place.
 */
const buildPropertyIdMap = (
  { sourceProperties, targetProperties }: TransferColumns,
  valuedPropertyIds: ReadonlySet<SafeId<"property">>,
): Map<SafeId<"property">, SafeId<"property">> => {
  const propertyIdMap = new Map<SafeId<"property">, SafeId<"property">>();
  const taken = new Set<SafeId<"property">>();
  const pair = (
    sourceId: SafeId<"property">,
    targetId: SafeId<"property"> | undefined,
  ) => {
    if (targetId !== undefined && !taken.has(targetId)) {
      taken.add(targetId);
      propertyIdMap.set(sourceId, targetId);
    }
  };
  let targetSystemFileId: SafeId<"property"> | undefined;
  const sourceClassifierId = findClassifierId(sourceProperties);
  const targetClassifierId = findClassifierId(targetProperties);
  for (const prop of targetProperties) {
    if (prop.system && prop.content.type === "file") {
      targetSystemFileId = prop.id;
    }
  }
  if (targetSystemFileId === undefined) {
    // Every workspace is created with a system file property (see
    // workspaces/create.ts); a target missing it is a structural invariant
    // violation, not an input to silently drop the document's file field for.
    panic("Target workspace is missing its system file property");
  }
  const byName: PropertyMappingRow[] = [];
  for (const sourceProp of sourceProperties) {
    if (sourceProp.system && sourceProp.content.type === "file") {
      pair(sourceProp.id, targetSystemFileId);
    } else if (sourceProp.id === sourceClassifierId) {
      pair(sourceProp.id, targetClassifierId);
    } else if (!isLegacyClassifier(sourceProp)) {
      byName.push(sourceProp);
    }
  }
  const nameAndKind = ({ name, content }: PropertyMappingRow) =>
    `${name}:${content.type}`;
  const pairByName = (targetColumns: readonly PropertyMappingRow[]) => {
    const targetsByKey = Map.groupBy(targetColumns, nameAndKind);
    const unplaced = byName.filter(({ id }) => !propertyIdMap.has(id));
    for (const [key, sources] of Map.groupBy(unplaced, nameAndKind)) {
      const targets = targetsByKey.get(key);
      if (targets === undefined) {
        continue;
      }
      const placed = new Set(
        [
          ...sources.filter(({ id }) => valuedPropertyIds.has(id)),
          ...sources.filter(({ id }) => !valuedPropertyIds.has(id)),
        ].slice(0, targets.length),
      );
      for (const [index, { id }] of sources
        .filter((source) => placed.has(source))
        .entries()) {
        pair(id, targets.at(index)?.id);
      }
    }
  };
  // AI fills in a document type column, so it only serves what is left over.
  const isDocumentType = (prop: PropertyMappingRow) =>
    prop.id === targetClassifierId || isLegacyClassifier(prop);
  const free = targetProperties.filter(({ id }) => !taken.has(id));
  pairByName(free.filter((prop) => !isDocumentType(prop)));
  pairByName(free.filter(isDocumentType));
  return propertyIdMap;
};

const readTransferColumns = async (
  tx: Transaction,
  sourceWorkspaceId: SafeId<"workspace">,
  targetWorkspaceId: SafeId<"workspace">,
): Promise<TransferColumns> => {
  const columnsOf = async (workspaceId: SafeId<"workspace">) =>
    await tx.query.properties.findMany({
      where: { workspaceId: { eq: workspaceId } },
      columns: {
        id: true,
        name: true,
        content: true,
        system: true,
        role: true,
        tool: true,
      },
      // Which of two columns of one name is paired must not change by itself.
      orderBy: { id: "asc" },
      limit: LIMITS.propertiesCount,
    });
  const [sourceProperties, targetProperties] = await Promise.all([
    columnsOf(sourceWorkspaceId),
    columnsOf(targetWorkspaceId),
  ]);
  return { sourceProperties, targetProperties };
};

type ValidateTransferColumnsOptions = {
  tx: Transaction;
  sourceWorkspaceId: SafeId<"workspace">;
  targetWorkspaceId: SafeId<"workspace">;
  propertyIdMap: ReadonlyMap<SafeId<"property">, SafeId<"property">>;
  valuedPropertyIds: ReadonlySet<SafeId<"property">>;
};

const columnsChanged = () =>
  new HandlerError({
    status: 409,
    code: "entity_transfer_source_changed",
    retryable: true,
    message: "The columns of one of the matters changed. Try again.",
  });

/**
 * The columns were paired before the files were copied. A pair that changed
 * since would leave a value without its place, so the transfer starts over.
 */
const validateTransferColumns = async ({
  tx,
  sourceWorkspaceId,
  targetWorkspaceId,
  propertyIdMap,
  valuedPropertyIds,
}: ValidateTransferColumnsOptions): Promise<Result<void, HandlerError>> => {
  const held = await lockTransferTargetColumns({
    tx,
    workspaceId: targetWorkspaceId,
    propertyIds: [...propertyIdMap.values()],
  });
  if (!held) {
    return Result.err(columnsChanged());
  }
  const current = buildPropertyIdMap(
    await readTransferColumns(tx, sourceWorkspaceId, targetWorkspaceId),
    valuedPropertyIds,
  );
  if (
    current.size === propertyIdMap.size &&
    [...propertyIdMap].every(
      ([sourceId, targetId]) => current.get(sourceId) === targetId,
    )
  ) {
    return Result.ok();
  }
  return Result.err(columnsChanged());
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
  leftOut: TransferLeftOut;
};

/** The answer of an earlier copy the caller made under the same target id. */
const findCopyReplay = async ({
  safeDb,
  targetWorkspaceId,
  userId,
  sourceEntityId,
  targetEntityId,
  mappedField,
  leftOut,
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
      ...leftOut,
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
    droppedColumns: DroppedColumns;
    confirmedDroppedColumns: string | undefined;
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
  droppedColumns: { refusal: dropped },
  confirmedDroppedColumns,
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
    if (dropped?.type === "files") {
      return refuseDroppedFiles(dropped);
    }
    // Asked last, so nobody confirms a move that is refused anyway.
    return await refuseTransferLosses({
      tx,
      workspaceId: sourceWorkspaceId,
      entityIds,
      confirmedTaskLinks,
      droppedValues:
        dropped?.confirmation === confirmedDroppedColumns ? null : dropped,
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
    confirmedDroppedColumns,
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
  const valuedPropertyIds = collectValuedPropertyIds(sourceEntities).union(
    new Set(recoveryDrafts.map(({ propertyId }) => propertyId)),
  );
  // Folders and tasks may carry no cell at all, and need no column then.
  const needsColumns =
    recoveryDrafts.length > 0 ||
    sourceEntities.some(({ versions }) =>
      versions.some(({ fields }) => fields.length > 0),
    );
  let propertyIdMap = new Map<SafeId<"property">, SafeId<"property">>();
  let droppedColumns = NOTHING_DROPPED;
  if (needsColumns) {
    const columns = yield* Result.await(
      safeDb(
        async (tx) =>
          await readTransferColumns(tx, sourceWorkspaceId, targetWorkspaceId),
      ),
    );
    const columnNames = new Map(
      columns.sourceProperties.map(({ id, name }) => [id, name]),
    );
    // A column can go after the document was read.
    if (!valuedPropertyIds.isSubsetOf(columnNames)) {
      return Result.err(columnsChanged());
    }
    propertyIdMap = buildPropertyIdMap(columns, valuedPropertyIds);
    droppedColumns = readDroppedColumns({
      sourceEntities,
      columnNames,
      propertyIdMap,
      targetWorkspaceId,
    });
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
      droppedColumns,
      confirmedDroppedColumns,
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
            leftOut: droppedColumns.leftOut,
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
        validateColumns: needsColumns
          ? async (lockedTx) =>
              await validateTransferColumns({
                tx: lockedTx,
                sourceWorkspaceId,
                targetWorkspaceId,
                propertyIdMap,
                valuedPropertyIds,
              })
          : undefined,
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

        await touchMatterActivity({
          tx,
          workspaceId: sourceWorkspaceId,
          at: new Date(),
        });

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
    return await answerFailedCopy({
      error: LegalHoldActiveError.is(copied.error)
        ? legalHoldRefusal(copied.error)
        : copied.error,
      readReplay,
    });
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
    ...droppedColumns.leftOut,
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
    "resolving. Columns are matched by name and type. A copy leaves out the " +
    "values and files of columns the target matter does not have and lists " +
    "them as droppedColumns and droppedFiles. A move that would lose such " +
    "values, or the links between its items and tasks, is refused with the " +
    "list until you repeat it with confirmedDroppedColumns and " +
    "confirmedTaskLinks from that answer; a file without a file column there " +
    "is always refused. " +
    "Read-only entities are refused, and so is a move while an edit holds " +
    "text that is in no version: nothing moves, and the answer names the " +
    "document. Send your own targetEntityId with a copy " +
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
