import { panic, Result, TaggedError } from "better-result";
import { and, eq } from "drizzle-orm";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import {
  defaultDatabaseRetry,
  safeDbFromScoped,
  toSafeDbError,
} from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db";
import { entities, fields, pendingUploads } from "@/api/db/schema";
import type { PendingUploadFinalizedResult } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  captureError,
  createErrorCapture,
  detached,
} from "@/api/lib/analytics/capture";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  abandonBufferIntent,
  BUFFER_INTENT_DELETE_TIMEOUT_MS,
  BUFFER_INTENT_TELEMETRY,
  BUFFER_INTENT_WRITE_TIMEOUT_MS,
  isBufferIntentWorkspaceUnavailableError,
  lockObjectCleanupIntentsForWriter,
  objectWriterSettlementAfterCleanup,
  reserveBufferIntent,
  reserveObjectCleanupIntent,
  retirePublishedObjectCleanupIntentsInTransaction,
  settleObjectCleanupIntentsAfterWriter,
  startBufferIntentHeartbeat,
} from "@/api/lib/buffer-intent-reconciliation";
import {
  abortTransaction,
  transactionResult,
} from "@/api/lib/db/transaction-abort";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { allocateEntityStamp } from "@/api/lib/document-counter";
import type { DocumentSource } from "@/api/lib/document-source";
import { documentWriteRefusal } from "@/api/lib/entities/authorize-document-write";
import type { DocumentWriteRefusedError } from "@/api/lib/entities/authorize-document-write";
import { authorizeBufferWrite } from "@/api/lib/entities/buffer-write-authority";
import type { BufferWriteAuthority } from "@/api/lib/entities/buffer-write-authority";
import {
  insertNamedEntity,
  resolveSiblingNameForInsert,
} from "@/api/lib/entities/sibling-name-insert";
import { validateParentIdForInsert } from "@/api/lib/entities/validate-parent-id";
import { lockWorkspaceForEntityCreate } from "@/api/lib/entity-cap-lock";
import { insertEntityVersion } from "@/api/lib/entity-versions/insert-entity-version";
import {
  enqueueImageThumbnailOrMarkFailed,
  enqueuePdfDerivativeOrMarkFailed,
} from "@/api/lib/file-derivative-queue";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import type { FileEncryption } from "@/api/lib/files/detect-file-encryption";
import {
  allocateFileObject,
  fileContentWithMintedObject,
} from "@/api/lib/files/file-object-ids";
import { pdfDerivativeStateForFile } from "@/api/lib/files/gotenberg";
import { thumbnailDerivativeStateForFile } from "@/api/lib/files/image-derivative";
import { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";
import type { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { storedDocumentBytes } from "@/api/lib/files/stored-document-bytes";
import { createFileKey } from "@/api/lib/files/utils";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { putS3ObjectWithSignal } from "@/api/lib/s3";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import {
  processExtraction,
  requestNativeExtractionRun,
} from "@/api/lib/search/process-extraction";
import { flushEntitySearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { findExactDuplicates } from "@/api/lib/uploads/exact-duplicates";
import type { ExactDuplicate } from "@/api/lib/uploads/exact-duplicates";
import { withTimeout } from "@/api/lib/with-timeout";
import { touchMatterActivity } from "@/api/lib/workspaces/matter-activity";

const cleanupSettlementFailure = failureSink({
  event: "entities.buffer_cleanup_settlement_failed",
  expected: [],
});

/** The stored file a new document or version was copied from. */
export type FileProvenance =
  | {
      /** A part of another stored file, such as an email's attachment. */
      type: "file_part";
      /** The part's address, such as `attachment:0`. */
      part: string;
      sourceEntityId: SafeId<"entity">;
      sourceFieldId: SafeId<"field">;
      sourceWorkspaceId: SafeId<"workspace">;
    }
  | {
      /** A file of a chat, saved to a matter by someone who can read it. */
      type: "chat_file";
      sourceFileId: SafeId<"userFile">;
    };

export type CreateEntityFromBufferInput = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user"> | null;
  recordAuditEvent: AuditRecorder;
  buffer: Uint8Array | ArrayBuffer;
  fileName: string;
  mimeType: string;
  /** From `detect-file-encryption.ts`, for these bytes. */
  encryption: FileEncryption;
  parentId?: SafeId<"entity"> | null | undefined;
  scanWarnings?: string[] | undefined;
  provenance?: FileProvenance | undefined;
  /** Required: a delayed member action rechecks its authority before any lock. */
  authority: BufferWriteAuthority;
  /** Provenance of the first version's bytes; recorded on the audit event too. */
  source?: DocumentSource | undefined;
  afterCreate?:
    | ((tx: Transaction, result: CreateEntityFromBufferValue) => Promise<void>)
    | undefined;
  dependencies?: CreateEntityFromBufferDependencies | undefined;
};

export type CreateEntityFromBufferDependencies = {
  broadcastWorkspaceResourceUpdated: typeof broadcastWorkspaceResourceUpdated;
  enqueueImageThumbnailOrMarkFailed: typeof enqueueImageThumbnailOrMarkFailed;
  enqueuePdfDerivativeOrMarkFailed: typeof enqueuePdfDerivativeOrMarkFailed;
  processExtraction: typeof processExtraction;
  requestNativeExtractionRun: typeof requestNativeExtractionRun;
  enqueueEntitySearchRepairs: typeof enqueueEntitySearchRepairs;
  flushEntitySearchRepairs: typeof flushEntitySearchRepairs;
};

const defaultCreateEntityFromBufferDependencies = {
  broadcastWorkspaceResourceUpdated,
  enqueueImageThumbnailOrMarkFailed,
  enqueuePdfDerivativeOrMarkFailed,
  processExtraction,
  enqueueEntitySearchRepairs,
  flushEntitySearchRepairs,
  requestNativeExtractionRun: async (options) =>
    await requestNativeExtractionRun(options),
} satisfies CreateEntityFromBufferDependencies;

class EntityLimitError extends TaggedError("EntityLimitError")<{
  message: string;
}> {}

class DocumentTooLargeError extends TaggedError("DocumentTooLargeError")<{
  message: string;
}> {}

class MissingFilePropertyError extends TaggedError("MissingFilePropertyError")<{
  message: string;
}> {}

class InvalidParentError extends TaggedError("InvalidParentError")<{
  message: string;
}> {}

/** The matter already holds what was to be filed: these bytes as a document's
 *  current file, or the document with the id the caller gave. */
export class SameBytesFiledError extends TaggedError("SameBytesFiledError")<{
  message: string;
  entityId: SafeId<"entity">;
  /** Not `name`, which on an error is its class. */
  documentName: string;
}> {}

const sameBytesFiled = ({
  entityId,
  entityName,
}: Pick<ExactDuplicate, "entityId" | "entityName">) =>
  new SameBytesFiledError({
    message: "The matter already holds this file",
    entityId,
    documentName: entityName,
  });

const findGivenId = async (
  tx: Transaction,
  {
    givenId,
    workspaceId,
  }: {
    givenId: SafeId<"entity"> | undefined;
    workspaceId: SafeId<"workspace">;
  },
) =>
  givenId === undefined
    ? undefined
    : await tx.query.entities.findFirst({
        columns: { name: true },
        where: { id: { eq: givenId }, workspaceId: { eq: workspaceId } },
      });

export type CreateEntityFromBufferValue = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  fileName: string;
  renamed: boolean;
};

export type CreateEntityFromBufferError =
  | DocumentTooLargeError
  | DocumentWriteRefusedError
  | EntityLimitError
  | InvalidParentError
  | MissingFilePropertyError
  | OrganizationFileUsageError;

export type CreateEntityFromBufferResult = Result<
  CreateEntityFromBufferValue,
  CreateEntityFromBufferError
>;

type CreateDocumentResult = Result<
  CreateEntityFromBufferValue,
  CreateEntityFromBufferError | SameBytesFiledError
>;

/**
 * How a creation keeps the matter to one document per file: when another
 * document's current file already holds these bytes, nothing is created and
 * `SameBytesFiledError` names that document. Every search but `none` runs
 * inside the creating transaction, under the matter's creation lock, so two
 * creations of the same bytes at once keep one document.
 */
type CopySearch =
  | "none"
  | "when-creating"
  /** Also before anything is reserved or stored, so that a matter without
   *  room for another document still names the one it has. */
  | "before-reserving";

/**
 * The same transactions, repeated when PostgreSQL ended one for another's
 * sake. Any other failure is the one the transaction rejected with.
 */
const repeatedAfterConflict =
  (scopedDb: ScopedDb): ScopedDb =>
  async (run) => {
    const attempted = await Result.tryPromise(
      { try: async () => await scopedDb(run), catch: toSafeDbError },
      defaultDatabaseRetry,
    );
    return attempted.isErr()
      ? abortTransaction(attempted.error.cause)
      : attempted.value;
  };

/** Why a matter of this status receives no document; no status, no matter. */
const refusalOfMatterStatus = (
  status: Parameters<typeof workspaceAcceptsWrites>[0],
) => {
  if (workspaceAcceptsWrites(status)) {
    return null;
  }
  return documentWriteRefusal(
    status === undefined ? "workspace-not-found" : "workspace-not-active",
  );
};

/**
 * The creators' one implementation: `createEntityFromBuffer`,
 * `createEntityFromBufferOnce` when the matter keeps one document per file,
 * and `createEntityFromBufferWithId` when the caller gives the document's id.
 */
const createDocument = async ({
  scopedDb,
  organizationId,
  workspaceId,
  userId,
  recordAuditEvent,
  buffer,
  fileName: rawFileName,
  mimeType,
  encryption,
  parentId,
  scanWarnings,
  provenance,
  authority,
  source,
  copySearch,
  givenId,
  afterCreate,
  dependencies = defaultCreateEntityFromBufferDependencies,
}: CreateEntityFromBufferInput & {
  copySearch: CopySearch;
  givenId?: SafeId<"entity">;
}): Promise<CreateDocumentResult> => {
  const submittedBytes =
    buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (submittedBytes.byteLength > FILE_SIZE_LIMIT_BYTES.document) {
    return Result.err(
      new DocumentTooLargeError({
        message: `Document exceeds the ${FILE_SIZE_LIMIT_BYTES.document}-byte size limit`,
      }),
    );
  }

  // A generated document can be built from a stamped download; the new
  // document must not inherit the reference of the one it came from. Size and
  // hash below are taken from the bytes this returns, never the submitted ones.
  const { bytes } = await storedDocumentBytes(submittedBytes);

  const requestedFileName = sanitizeFilenamePreservingExtension(rawFileName);
  let fileName = requestedFileName;
  const fileId = allocateFileObject();
  const s3Key = createFileKey({
    organizationId,
    workspaceId,
    fileId,
    mimeType,
  });

  const sha256Hex = hashSha256Hex(bytes);

  if (copySearch === "before-reserving") {
    const [copy] = await scopedDb(
      async (tx) =>
        await findExactDuplicates({
          tx,
          workspaceId,
          sha256Hexes: [sha256Hex],
        }),
    );
    if (copy !== undefined) {
      return Result.err(sameBytesFiled(copy));
    }
  }

  const entityId = givenId ?? createSafeId<"entity">();
  // Before anything is reserved or stored, so that a matter without room for
  // another document still names the one it has.
  const filed =
    givenId === undefined
      ? undefined
      : await scopedDb(
          async (tx) => await findGivenId(tx, { givenId, workspaceId }),
        );
  if (filed !== undefined) {
    return Result.err(sameBytesFiled({ entityId, entityName: filed.name }));
  }

  // Check for file property before uploading to avoid
  // orphaned S3 files if the property doesn't exist.
  const wsProperties = await scopedDb((tx) =>
    tx.query.properties.findMany({
      columns: { id: true, content: true },
      where: { workspaceId: { eq: workspaceId } },
      limit: LIMITS.propertiesCount,
    }),
  );
  const fileProperty = wsProperties.find((p) => p.content.type === "file");

  if (!fileProperty) {
    // A matter the caller no longer reaches shows no properties either.
    const matter = await scopedDb((tx) =>
      tx.query.workspaces.findFirst({
        columns: { status: true },
        where: { id: { eq: workspaceId } },
      }),
    );
    const refused = refusalOfMatterStatus(matter?.status);
    if (refused !== null) {
      return Result.err(refused);
    }
    return Result.err(
      new MissingFilePropertyError({
        message: "No file property found",
      }),
    );
  }

  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const safeDb = safeDbFromScoped(scopedDb);

  // Durably reserve this exact file id before publishing. A hard death after
  // the S3 write can therefore be distinguished from a committed entity and
  // cleaned by the bounded scheduler without adding a repair query to every
  // request.
  const claimed = await (async () => {
    if (userId === null) {
      // Service-owned documents have no human upload owner. The existing
      // exact-key intent protects their bytes through crash recovery.
      const reserved = await reserveObjectCleanupIntent({
        safeDb,
        organizationId,
        workspaceId,
        objectKey: s3Key,
      });
      return reserved.map((id) => ({ type: "service" as const, id }));
    }
    const reserved = await reserveBufferIntent({
      safeDb,
      organizationId,
      workspaceId,
      userId,
      purpose: "entity_create",
      purposeData: {
        type: "entity_create",
        propertyId: fileProperty.id,
        reservedFileId: fileId,
      },
      fileName,
      mimeType,
      sizeBytes: bytes.byteLength,
      sha256Hex,
    });
    return reserved.map((intent) => ({
      type: "user" as const,
      intent,
      stopHeartbeat: startBufferIntentHeartbeat({
        safeDb,
        intent,
        telemetry: BUFFER_INTENT_TELEMETRY.entity_create,
      }),
    }));
  })();
  if (claimed.isErr()) {
    if (isBufferIntentWorkspaceUnavailableError(claimed.error)) {
      return Result.err(documentWriteRefusal("workspace-not-active"));
    }
    throw claimed.error;
  }
  const publication = claimed.value;
  let writeState: "confirmed" | "uncertain" = "uncertain";

  try {
    const cleanupObject = async (): Promise<
      { status: "deleted" } | { status: "failed" }
    > => {
      const cleanup = Result.flatten(
        await Result.tryPromise({
          try: async () =>
            await withTimeout(
              async (signal) =>
                await deleteOrganizationFileWithSignal(s3Key, signal),
              {
                label: "buffer-entity-writer-cleanup.delete",
                timeoutMs: BUFFER_INTENT_DELETE_TIMEOUT_MS,
              },
            ),
          catch: (cause) => cause,
        }),
      );
      if (Result.isError(cleanup)) {
        captureError(
          cleanup.error,
          handlerErrorContext("entities.cleanupObject.cleanup_error", {
            entityId,
            objectKey: s3Key,
          }),
        );
        return { status: "failed" };
      }
      return { status: "deleted" };
    };

    const settleUncertainWrite = async () => {
      // A transport failure is ambiguous: S3 may publish after this immediate
      // delete completes. Keep the intent recoverable so later sweeps remove
      // any late publication; the heartbeat stops in finally below.
      const cleanupSucceeded = (await cleanupObject()).status === "deleted";
      if (publication.type === "service") {
        const settled = await settleObjectCleanupIntentsAfterWriter({
          safeDb,
          intentIds: [publication.id],
          objectState: objectWriterSettlementAfterCleanup({
            cleanupSucceeded,
            writeState,
          }),
        });
        if (settled.isErr()) {
          observeFailure(settled.error, {
            sink: cleanupSettlementFailure,
            ctx: { entityId },
          });
        }
      }
    };

    try {
      if (!isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")) {
        await withTimeout(
          async (signal) =>
            await putS3ObjectWithSignal(s3Key, bytes, mimeType, signal),
          {
            label: "buffer-entity-writer-put",
            timeoutMs: BUFFER_INTENT_WRITE_TIMEOUT_MS,
          },
        );
      } else {
        const fileWrite = await writeOrganizationFile({
          organizationId,
          objectKey: s3Key,
          sizeBytes: bytes.byteLength,
          content: bytes,
          write: async ({ content, objectKey }) =>
            await withTimeout(
              async (signal) =>
                await putS3ObjectWithSignal(
                  objectKey,
                  content,
                  mimeType,
                  signal,
                ),
              {
                label: "buffer-entity-writer-put",
                timeoutMs: BUFFER_INTENT_WRITE_TIMEOUT_MS,
              },
            ),
        });
        if (Result.isError(fileWrite)) {
          await settleUncertainWrite();
          return Result.err(fileWrite.error);
        }
      }
    } catch (error) {
      await settleUncertainWrite();
      throw error;
    }

    writeState = "confirmed";

    // `scopedDb` cannot distinguish a callback rollback from a lost COMMIT
    // acknowledgement. The intent finalization is atomic with the entity rows;
    // this flag prevents deleting bytes that an ambiguously committed entity
    // may already reference. A real rollback leaves a stale scanning intent for
    // the bounded reconciler.
    const transactionState = { durableReferencePrepared: false };
    const releaseUnreferencedObject = async () => {
      if (transactionState.durableReferencePrepared) {
        return;
      }
      const cleanupSucceeded = (await cleanupObject()).status === "deleted";
      if (publication.type === "service") {
        const settled = await settleObjectCleanupIntentsAfterWriter({
          safeDb,
          intentIds: [publication.id],
          objectState: objectWriterSettlementAfterCleanup({
            cleanupSucceeded,
            writeState,
          }),
        });
        if (settled.isErr()) {
          observeFailure(settled.error, {
            sink: cleanupSettlementFailure,
            ctx: { entityId },
          });
        }
      } else if (cleanupSucceeded) {
        await abandonBufferIntent({
          safeDb,
          intent: publication.intent,
          reason: "Server-generated entity transaction failed",
          telemetry: BUFFER_INTENT_TELEMETRY.entity_create,
        });
      }
    };
    // The bytes are stored and counted above, so a repeat writes only rows.
    const transact = repeatedAfterConflict(scopedDb);
    const creating = transactionResult(transact, async (tx) => {
      // Only a rolled back attempt is repeated, and its rows went with it.
      transactionState.durableReferencePrepared = false;
      // Delayed actors must lock their current authority before the
      // workspace cap/lifecycle row. This preserves the canonical member →
      // assignment → workspace lock order used by role and access changes.
      await authorizeBufferWrite(authority, tx, "update");
      // See `lockWorkspacesForEntityCap` for the canonical lock
      // order every entity-creating path follows (issue #1139).
      const workspaceStatus = await lockWorkspaceForEntityCreate(
        tx,
        workspaceId,
      );
      // Callers authorize the matter before producing the bytes; the status
      // is read again under the lock so a matter archived or scheduled for
      // deletion in between receives nothing.
      const refused = refusalOfMatterStatus(workspaceStatus);
      if (refused !== null) {
        return Result.err(refused);
      }
      if (publication.type === "service") {
        await lockObjectCleanupIntentsForWriter(tx, [publication.id]);
      }

      const filedMeanwhile = await findGivenId(tx, { givenId, workspaceId });
      if (filedMeanwhile !== undefined) {
        return Result.err(
          sameBytesFiled({ entityId, entityName: filedMeanwhile.name }),
        );
      }

      // The authoritative limit check must stay in the same
      // transaction as the insert, behind the lock above, to avoid
      // TOCTOU races.
      const entityCount = await tx.$count(
        entities,
        eq(entities.workspaceId, workspaceId),
      );
      if (entityCount >= LIMITS.entitiesCount) {
        return Result.err(
          new EntityLimitError({
            message: "Entities limit reached",
          }),
        );
      }

      // The earlier parent lookup is only a fail-fast preflight. Recheck and
      // lock the row here so it cannot disappear between validation and insert.
      if (parentId) {
        const parentError = await validateParentIdForInsert({
          tx,
          parentId,
          workspaceId,
        });
        if (parentError) {
          return Result.err(new InvalidParentError({ message: parentError }));
        }
      }

      const entityStamp = await allocateEntityStamp(tx, workspaceId);

      const resolvedName = await resolveSiblingNameForInsert({
        tx,
        workspaceId,
        parentId: parentId ?? null,
        name: requestedFileName,
        kind: "document",
      });
      fileName = resolvedName.fileName;

      await insertNamedEntity(tx, {
        id: entityId,
        workspaceId,
        name: resolvedName.name,
        parentId: parentId ?? null,
        createdBy: userId,
        docSequence: entityStamp.docSequence,
      });

      await insertEntityVersion(tx, {
        id: entityVersionId,
        workspaceId,
        entityId,
        versionNumber: 1,
        stamp: entityStamp.stamp,
        ...(source !== undefined && { source }),
      });

      await tx
        .update(entities)
        .set({ currentVersionId: entityVersionId })
        .where(eq(entities.id, entityId));

      await tx.insert(fields).values({
        id: fieldId,
        workspaceId,
        propertyId: fileProperty.id,
        entityVersionId,
        content: fileContentWithMintedObject({
          type: "file",
          version: 1,
          id: fileId,
          fileName,
          mimeType,
          sizeBytes: bytes.byteLength,
          encryption,
          sha256Hex,
          pdfFileId: null,
          pdfDerivative: pdfDerivativeStateForFile({
            encrypted: encryption.encrypted,
            mimeType,
          }),
          thumbnailFileId: null,
          thumbnailDerivative: thumbnailDerivativeStateForFile({
            encrypted: encryption.encrypted,
            mimeType,
          }),
          ...(scanWarnings !== undefined && { scanWarnings }),
        }),
      });

      await touchMatterActivity({ tx, workspaceId, at: new Date() });

      // Durable extraction request, committed with the file it reads. The
      // post-commit call below only accelerates the queue handoff.
      await dependencies.requestNativeExtractionRun({ entityId, tx });
      await dependencies.enqueueEntitySearchRepairs(tx, [entityId]);

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: entityId,
        changes: {
          created: {
            old: null,
            new: {
              kind: "document",
              fileName,
              mimeType,
              sizeBytes: bytes.byteLength,
              propertyId: fileProperty.id,
              parentId: parentId ?? null,
            },
          },
        },
        ...((provenance !== undefined || source !== undefined) && {
          metadata: {
            ...(provenance !== undefined && { provenance }),
            ...(source !== undefined && { source }),
          },
        }),
      });

      if (copySearch !== "none") {
        const [copy] = await findExactDuplicates({
          tx,
          workspaceId,
          sha256Hexes: [sha256Hex],
          exceptEntityId: entityId,
        });
        if (copy !== undefined) {
          return Result.err(sameBytesFiled(copy));
        }
      }

      await afterCreate?.(tx, {
        entityId,
        entityVersionId,
        fieldId,
        fileName,
        renamed: fileName !== requestedFileName,
      });

      if (publication.type === "service") {
        await retirePublishedObjectCleanupIntentsInTransaction({
          tx,
          intentIds: [publication.id],
        });
      } else {
        const finalizedResult: Extract<
          PendingUploadFinalizedResult,
          { type: "entity_create" }
        > = {
          type: "entity_create",
          entityId,
          fileId,
          fileName,
          renamed: fileName !== requestedFileName,
        };
        // audit: skip — intent bookkeeping is atomic with the audited entity.
        const finalizedRows = await tx
          .update(pendingUploads)
          .set({
            status: "finalized",
            finalizedResult,
            finalizedAt: new Date(),
          })
          .where(
            and(
              eq(pendingUploads.id, publication.intent.id),
              eq(pendingUploads.status, "scanning"),
              eq(
                pendingUploads.claimedByRequestId,
                publication.intent.claimRequestId,
              ),
            ),
          )
          .returning({ id: pendingUploads.id });
        if (!finalizedRows.at(0)) {
          panic("Entity buffer intent finalize returned no row");
        }
      }
      transactionState.durableReferencePrepared = true;
      return Result.ok();
    });
    // A refusal or a rejection leaves the object unreferenced; once the rows
    // that reference it are prepared, the release does nothing.
    const created = await (async () => {
      try {
        return await creating;
      } finally {
        await releaseUnreferencedObject();
      }
    })();
    if (created.isErr()) {
      return Result.err(created.error);
    }
  } finally {
    if (publication.type === "user") {
      await publication.stopHeartbeat();
    }
  }

  afterCommit(() => {
    // recovered-by: documentProcessing.dispatchNativeExtraction
    detached(
      async () =>
        dependencies
          .processExtraction(entityId)
          .catch(
            createErrorCapture(
              handlerErrorContext(
                "createEntityFromBuffer.dependencies_processExtraction",
              ),
            ),
          ),
      "create-from-buffer.process-extraction",
    );
  });
  afterCommit(() => {
    // recovered-by: search.repairProjections
    detached(
      async () =>
        dependencies
          .flushEntitySearchRepairs([entityId])
          .catch(
            createErrorCapture(
              handlerErrorContext(
                "createEntityFromBuffer.flushEntitySearchRepairs",
              ),
            ),
          ),
      "create-from-buffer.flush-entity-search-repairs",
    );
  });

  afterCommit(() => {
    // recovered-by: files.repairDerivatives
    detached(
      async () =>
        dependencies
          .enqueuePdfDerivativeOrMarkFailed({
            encrypted: encryption.encrypted,
            entityId,
            fieldId,
            mimeType,
            organizationId,
            userId,
            workspaceId,
          })
          .catch(
            createErrorCapture(
              handlerErrorContext("entityBuffer.enqueuePdfDerivative"),
            ),
          ),
      "create-from-buffer.enqueue-pdf-derivative-or-mark-failed",
    );
  });

  afterCommit(() => {
    // recovered-by: files.repairDerivatives
    detached(
      async () =>
        dependencies
          .enqueueImageThumbnailOrMarkFailed({
            encrypted: encryption.encrypted,
            entityId,
            fieldId,
            mimeType,
            organizationId,
            userId,
            workspaceId,
          })
          .catch(
            createErrorCapture(
              handlerErrorContext("entityBuffer.enqueueThumbnail"),
            ),
          ),
      "create-from-buffer.enqueue-image-thumbnail-or-mark-failed",
    );
  });

  dependencies.broadcastWorkspaceResourceUpdated(
    workspaceId,
    resourceRef({ type: RESOURCE_TYPE.ENTITY, id: entityId }),
  );

  return Result.ok({
    entityId,
    entityVersionId,
    fieldId,
    fileName,
    renamed: fileName !== requestedFileName,
  });
};

/**
 * Create a new entity from a raw file buffer. Handles S3
 * upload, Gotenberg PDF conversion, DB entity creation,
 * and triggers search extraction.
 *
 * Shared between the upload handler and AI chat tools.
 */
export const createEntityFromBuffer = async (
  input: CreateEntityFromBufferInput,
): Promise<CreateEntityFromBufferResult> => {
  const created = await createDocument({ ...input, copySearch: "none" });
  if (Result.isOk(created)) {
    return Result.ok(created.value);
  }
  const { error } = created;
  return SameBytesFiledError.is(error)
    ? panic("Only a one-copy create checks for the same bytes")
    : Result.err(error);
};

/**
 * `createEntityFromBuffer` for a caller that derives the document's id from
 * what it files: a repeat finds the document the first call created, leaves
 * it as it is, and answers with the name it has now.
 */
export const createEntityFromBufferWithId = async ({
  entityId,
  ...input
}: CreateEntityFromBufferInput & { entityId: SafeId<"entity"> }): Promise<
  Result<
    Pick<CreateEntityFromBufferValue, "fileName">,
    CreateEntityFromBufferError
  >
> => {
  const created = await createDocument({
    ...input,
    copySearch: "none",
    givenId: entityId,
  });
  if (Result.isOk(created)) {
    return Result.ok({ fileName: created.value.fileName });
  }
  const { error } = created;
  return SameBytesFiledError.is(error)
    ? Result.ok({ fileName: error.documentName })
    : Result.err(error);
};

/**
 * `createEntityFromBuffer` that keeps the matter to one document per file:
 * when another document's current file already holds the same bytes,
 * nothing is created and `SameBytesFiledError` names that document.
 */
export const createEntityFromBufferOnce = async ({
  copySearch = "when-creating",
  ...input
}: CreateEntityFromBufferInput & {
  copySearch?: Exclude<CopySearch, "none"> | undefined;
}): Promise<CreateDocumentResult> =>
  await createDocument({ ...input, copySearch });
