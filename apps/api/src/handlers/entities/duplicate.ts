import { panic, Result } from "better-result";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db";
import type { FieldContent } from "@/api/db/schema-validators";
import {
  answerFailedCopy,
  collectFileCopySources,
  copyEntities,
  type CopyEntitiesDependencies,
  copyFileObjects,
  CURRENT_VERSION_SELECT,
  ENTITY_SNAPSHOT_COLUMNS,
  type EntitySnapshot,
  folderSubtreeWhere,
  getFolderSubtree,
  isEntityCopyStored,
  remapFileIds,
  rollbackS3Copies,
  selectTransferableEntries,
  snapshotOfCurrentVersion,
} from "@/api/handlers/entities/copy-utils";
import { entityFileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { enqueueDocumentProcessingRun } from "@/api/lib/document-processing-enqueue";
import { handoffDocumentProcessingRunsAfterCommit } from "@/api/lib/document-processing-handoff";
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
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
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

const duplicateEntityBodySchema = v.object({
  entityId: resourceIdSchema("entity"),
  name: v.optional(
    v.pipe(v.string(), v.minLength(1), v.maxLength(LIMITS.entityNameMaxLength)),
  ),
  targetEntityId: v.optional(resourceIdSchema("entity", { usage: "creation" })),
});

type DuplicateEntityHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  body: v.InferOutput<typeof duplicateEntityBodySchema>;
  dependencies: DuplicateEntityDependencies;
};

type DuplicateReplay = {
  id: SafeId<"entity">;
  name: string;
  currentVersion: {
    fields: { id: SafeId<"field">; content: FieldContent }[];
  } | null;
};

const duplicateReplayPayload = ({
  id,
  name,
  currentVersion,
}: DuplicateReplay) => {
  const version = currentVersion ?? panic("Duplicate has no current version");
  const fileField = version.fields.find(
    ({ content }) => content.type === "file",
  );
  return { entityId: id, fieldId: fileField?.id ?? null, name };
};

export type DuplicateEntityDependencies = CopyEntitiesDependencies & {
  deleteCopiedObjects?: typeof deleteOrganizationFilesWithSignal;
  enqueueDocumentProcessingRun: typeof enqueueDocumentProcessingRun;
  fileUsageDb?: Parameters<typeof copyFileObjects>[0]["fileUsageDb"];
  flushEntitySearchRepairs: typeof flushEntitySearchRepairs;
  flushWorkspaceSearchRepairs: typeof flushWorkspaceSearchRepairs;
  lockCopyPublicationIntentsInTransaction: typeof lockCopyPublicationIntentsInTransaction;
  retirePublishedCopyIntentsInTransaction: typeof retirePublishedCopyIntentsInTransaction;
};

const defaultDuplicateEntityDependencies = {
  enqueueDocumentProcessingRun,
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
  flushEntitySearchRepairs,
  flushWorkspaceSearchRepairs,
  lockCopyPublicationIntentsInTransaction,
  requestNativeExtractionRuns,
  retirePublishedCopyIntentsInTransaction,
} satisfies DuplicateEntityDependencies;

const DUPLICATE_CAPTURE_CONTEXT = {
  searchRepair: handlerErrorContext("duplicateEntityHandler.rejection"),
  matterSearchRepair: handlerErrorContext(
    "duplicateEntityHandler.flushMatterSearch",
  ),
  documentProcessing: handlerErrorContext(
    "duplicateEntityHandler.handoffCommittedDocumentProcessingRuns",
  ),
  pdfDerivative: handlerErrorContext(
    "duplicateEntityHandler.enqueuePdfDerivativeOrMarkFailed",
  ),
  imageThumbnail: handlerErrorContext(
    "duplicateEntityHandler.enqueueImageThumbnailOrMarkFailed",
  ),
} as const;

type DuplicateReplayOptions = Pick<
  DuplicateEntityHandlerProps,
  "safeDb" | "workspaceId" | "userId"
> & {
  sourceEntityId: SafeId<"entity">;
  targetEntityId: SafeId<"entity">;
};

const findDuplicateReplay = async ({
  safeDb,
  workspaceId,
  userId,
  sourceEntityId,
  targetEntityId,
}: DuplicateReplayOptions) =>
  await safeDb(
    async (tx) =>
      await tx.query.entities.findFirst({
        where: {
          id: { eq: targetEntityId },
          workspaceId: { eq: workspaceId },
          createdBy: { eq: userId },
          duplicateSourceEntityId: { eq: sourceEntityId },
        },
        columns: { id: true, name: true },
        with: {
          currentVersion: {
            columns: { id: true },
            with: {
              fields: {
                columns: { id: true, content: true },
                orderBy: { id: "asc" },
                limit: LIMITS.propertiesCount,
              },
            },
          },
        },
      }),
  );

/** PDF and thumbnail derivatives for one copied file, after commit. */
const startCopyDerivatives = (
  file: Parameters<typeof enqueuePdfDerivativeOrMarkFailed>[0],
) => {
  startFileDerivativeAfterCommit({
    enqueue: enqueuePdfDerivativeOrMarkFailed,
    file,
    context: DUPLICATE_CAPTURE_CONTEXT.pdfDerivative,
  });
  startFileDerivativeAfterCommit({
    enqueue: enqueueImageThumbnailOrMarkFailed,
    file,
    context: DUPLICATE_CAPTURE_CONTEXT.imageThumbnail,
  });
};

const duplicateEntityHandler = async function* ({
  safeDb,
  organizationId,
  workspaceId,
  userId,
  recordAuditEvent,
  body: { entityId: sourceEntityId, name, targetEntityId },
  dependencies,
}: DuplicateEntityHandlerProps) {
  const source = yield* Result.await(
    safeDb(async (tx) => {
      const entity = await tx.query.entities.findFirst({
        where: { id: { eq: sourceEntityId }, workspaceId: { eq: workspaceId } },
        columns: ENTITY_SNAPSHOT_COLUMNS,
        with: CURRENT_VERSION_SELECT,
      });
      return entity && snapshotOfCurrentVersion(entity);
    }),
  );

  if (!source) {
    return Result.err(
      new HandlerError({ status: 404, message: "Entity not found" }),
    );
  }

  if (targetEntityId) {
    const replayed = yield* Result.await(
      findDuplicateReplay({
        safeDb,
        workspaceId,
        userId,
        sourceEntityId,
        targetEntityId,
      }),
    );
    if (replayed) {
      return Result.ok(duplicateReplayPayload(replayed));
    }
  }

  let sourceEntities: EntitySnapshot[] = [source];
  if (source.kind === "folder") {
    const folderEntities = yield* Result.await(
      safeDb(async (tx) => {
        const rows = await tx.query.entities.findMany({
          where: folderSubtreeWhere({
            sourceWorkspaceId: workspaceId,
            sourceEntityId,
          }),
          columns: ENTITY_SNAPSHOT_COLUMNS,
          with: CURRENT_VERSION_SELECT,
          limit: LIMITS.entitiesCount,
        });
        return rows.map(snapshotOfCurrentVersion);
      }),
    );

    const subtree = getFolderSubtree(folderEntities, sourceEntityId);
    if (!subtree) {
      return Result.err(
        new HandlerError({ status: 404, message: "Entity not found" }),
      );
    }

    sourceEntities = subtree;
  }

  sourceEntities = yield* selectTransferableEntries({
    sourceEntities,
    sourceEntityId,
    transfer: { type: "copy" },
  });

  const fileCopySources = collectFileCopySources({
    sourceEntities,
    organizationId,
    sourceWorkspaceId: workspaceId,
  });

  const copiedS3Keys: string[] = [];
  const fileMappings = await copyFileObjects({
    sources: fileCopySources,
    organizationId,
    targetWorkspaceId: workspaceId,
    copiedS3Keys,
    ...(dependencies.fileUsageDb === undefined
      ? {}
      : { fileUsageDb: dependencies.fileUsageDb }),
  });
  if (Result.isError(fileMappings)) {
    await rollbackS3Copies(copiedS3Keys, dependencies.deleteCopiedObjects);
    captureError(
      fileMappings.error,
      handlerErrorContext(
        "entities.duplicateEntityHandler.fileMappings_error",
        { workspaceId, sourceEntityId },
      ),
    );
    return Result.err(
      new HandlerError({ status: 500, message: "Failed to copy files" }),
    );
  }

  const remappedEntities = remapFileIds(sourceEntities, fileMappings.value);

  // The copies land in the source's own matter.
  const publication = { organizationId, workspaceIds: [workspaceId] };
  const written = await commitFileCopy(
    async (tx) => {
      const copyCleanupIntentIds = fileMappings.value.flatMap(
        ({ cleanupIntentIds }) => cleanupIntentIds,
      );
      abortCopyPublicationTransaction(
        await dependencies.lockCopyPublicationIntentsInTransaction({
          intentIds: copyCleanupIntentIds,
          ...publication,
          tx,
          workspaceMode: "update",
        }),
      );
      const copied = await copyEntities({
        organizationId,
        tx,
        targetWorkspaceId: workspaceId,
        targetParentId: source.parentId,
        userId,
        recordAuditEvent,
        sourceEntityId,
        sourceEntities: remappedEntities,
        targetRootEntityId: targetEntityId,
        targetRootName: name,
        // A duplicate is a new document in the same matter: its own
        // version 1, its own stamp and code.
        transfer: { type: "copy" },
        fieldMapping: { type: "omit" },
        dependencies,
      });
      if (Result.isError(copied)) {
        return copied;
      }
      abortCopyPublicationTransaction(
        await dependencies.retirePublishedCopyIntentsInTransaction({
          intentIds: copyCleanupIntentIds,
          ...publication,
          tx,
        }),
      );
      return copied;
    },
    {
      safeDb,
      isStored: async (tx, copy) => await isEntityCopyStored(tx, copy),
      deleteCopiedFiles: async () => {
        await rollbackS3Copies(copiedS3Keys, dependencies.deleteCopiedObjects);
      },
    },
  );
  if (Result.isError(written)) {
    const answer = await answerFailedCopy({
      error: written.error,
      readReplay:
        targetEntityId === undefined
          ? undefined
          : async () =>
              await findDuplicateReplay({
                safeDb,
                workspaceId,
                userId,
                sourceEntityId,
                targetEntityId,
              }),
    });
    return answer.map(duplicateReplayPayload);
  }

  const txResult = written.value;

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
    context: DUPLICATE_CAPTURE_CONTEXT.searchRepair,
  });
  flushSearchRepairsAfterCommit({
    flush: dependencies.flushWorkspaceSearchRepairs,
    ids: txResult.markedWorkspaceIds,
    context: DUPLICATE_CAPTURE_CONTEXT.matterSearchRepair,
  });

  handoffDocumentProcessingRunsAfterCommit({
    enqueue: dependencies.enqueueDocumentProcessingRun,
    runIds: txResult.nativeExtractionRunIds,
    context: DUPLICATE_CAPTURE_CONTEXT.documentProcessing,
  });

  // The copies reference fresh file IDs, so each needs its own
  // PDF/thumbnail derivatives.
  for (const fileField of txResult.fileFields) {
    startCopyDerivatives({ ...fileField, organizationId, userId, workspaceId });
  }

  return Result.ok({
    entityId: txResult.entityId,
    fieldId:
      txResult.fileFields.find(({ entityId }) => entityId === txResult.entityId)
        ?.fieldId ?? null,
    name:
      txResult.copiedEntities.find(
        ({ entityId }) => entityId === txResult.entityId,
      )?.name ?? panic("Duplicate root was not returned"),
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
    "Copy one document, or a folder with its whole subtree, inside the same " +
    "matter, placing the copy alongside the original. Stored files are " +
    "copied too, so the copies own their own bytes and get their own text " +
    "extraction and PDF and thumbnail derivatives. Use " +
    "entities.copy to copy into a different matter.",
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityFileRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  body: duplicateEntityBodySchema,
} satisfies WorkspaceHandlerConfig;

export const createDuplicateEntity = (
  dependencies: DuplicateEntityDependencies = defaultDuplicateEntityDependencies,
) =>
  createSafeHandler(
    config,
    async function* ({
      safeDb,
      session,
      user,
      workspaceId,
      body,
      recordAuditEvent,
    }) {
      return yield* duplicateEntityHandler({
        safeDb,
        organizationId: session.activeOrganizationId,
        workspaceId,
        userId: user.id,
        recordAuditEvent,
        body,
        dependencies,
      });
    },
  );

const duplicateEntity = createDuplicateEntity();

export default duplicateEntity;
