import { panic, Result, TaggedError } from "better-result";
import { and, eq } from "drizzle-orm";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import type { SafeDb } from "@/api/db/safe-db-types";
import { pendingUploads } from "@/api/db/schema";
import { onMatter } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import {
  captureError,
  createErrorCapture,
  detached,
} from "@/api/lib/analytics/capture";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  abandonBufferIntent,
  BUFFER_INTENT_DELETE_TIMEOUT_MS,
  BUFFER_INTENT_TELEMETRY,
  BUFFER_INTENT_WRITE_TIMEOUT_MS,
  isBufferIntentWorkspaceUnavailableError,
  reserveBufferIntent,
  startBufferIntentHeartbeat,
} from "@/api/lib/buffer-intent-reconciliation";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import type { DocumentSource } from "@/api/lib/document-source";
import type { BufferWriteAuthority } from "@/api/lib/entities/buffer-write-authority";
import type { FileProvenance } from "@/api/lib/entities/create-from-buffer";
import { versionDiffWork } from "@/api/lib/entity-versions/version-diff-work";
import {
  findKeptVersion,
  keepsCurrentBytes,
  REPLACES_OUTSIDE_SHARED_EDITS,
  writeFileVersion,
} from "@/api/lib/entity-versions/write-file-version";
import type {
  FileVersionWritePolicy,
  WriteFileVersionResult,
} from "@/api/lib/entity-versions/write-file-version";
import {
  enqueueImageThumbnailOrMarkFailed,
  enqueuePdfDerivativeOrMarkFailed,
} from "@/api/lib/file-derivative-queue";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import type { FileEncryption } from "@/api/lib/files/detect-file-encryption";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";
import type { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { storedDocumentBytes } from "@/api/lib/files/stored-document-bytes";
import { createFileKey } from "@/api/lib/files/utils";
import { readSavedFolioCollabRooms } from "@/api/lib/folio-collab-rooms";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { oweWork, startOwedWork } from "@/api/lib/idempotency/owed-work";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { putS3ObjectWithSignal } from "@/api/lib/s3";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import {
  processExtraction,
  requestNativeExtractionRun,
} from "@/api/lib/search/process-extraction";
import { flushEntitySearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { withTimeout } from "@/api/lib/with-timeout";

class EntityVersionTargetError extends TaggedError("EntityVersionTargetError")<{
  code:
    | "current-version-not-found"
    | "current-version-changed"
    | "document-too-large"
    | "edit-session-open"
    | "entity-not-found"
    | "entity-read-only"
    | "external-link-changed"
    | "missing-file-field"
    | "source-version-not-found"
    | "target-file-not-found"
    | "unsaved-shared-edit"
    | "workspace-not-active";
  message: string;
}> {}

export type EntityVersionTargetErrorCode = EntityVersionTargetError["code"];

type CreateEntityVersionFromBufferInput = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  buffer: Uint8Array | ArrayBuffer;
  fileName: string;
  mimeType: string;
  /** From `detect-file-encryption.ts`, for these bytes. */
  encryption: FileEncryption;
  source: DocumentSource | null;
  /** The stored file the bytes were copied from; recorded on the audit event. */
  provenance?: FileProvenance | undefined;
  writePolicy: FileVersionWritePolicy;
  scanWarnings?: string[] | undefined;
  /** Required: a delayed member action rechecks its authority before any lock. */
  authority: BufferWriteAuthority;
  afterWrite?:
    | ((
        tx: Transaction,
        result: Extract<WriteFileVersionResult, { status: "ok" }>,
      ) => Promise<void>)
    | undefined;
  dependencies?: CreateEntityVersionFromBufferDependencies | undefined;
};

export type CreateEntityVersionFromBufferDependencies = {
  allocateFileObject: typeof allocateFileObject;
  createFileKey: typeof createFileKey;
  readSavedFolioCollabRooms: typeof readSavedFolioCollabRooms;
  writeFileVersion: typeof writeFileVersion;
  processExtraction: typeof processExtraction;
  requestNativeExtractionRun: typeof requestNativeExtractionRun;
  enqueueEntitySearchRepairs: typeof enqueueEntitySearchRepairs;
  flushEntitySearchRepairs: typeof flushEntitySearchRepairs;
  enqueuePdfDerivativeOrMarkFailed: typeof enqueuePdfDerivativeOrMarkFailed;
  enqueueImageThumbnailOrMarkFailed: typeof enqueueImageThumbnailOrMarkFailed;
  oweWork: typeof oweWork;
  startOwedWork: typeof startOwedWork;
  broadcast: Parameters<typeof broadcastWorkspaceResourceUpdated>[2];
};

const CREATE_ENTITY_VERSION_FROM_BUFFER_DEPENDENCIES: CreateEntityVersionFromBufferDependencies =
  {
    allocateFileObject,
    createFileKey,
    readSavedFolioCollabRooms,
    writeFileVersion,
    processExtraction,
    requestNativeExtractionRun: async (options) =>
      await requestNativeExtractionRun(options),
    enqueueEntitySearchRepairs,
    flushEntitySearchRepairs,
    enqueuePdfDerivativeOrMarkFailed,
    enqueueImageThumbnailOrMarkFailed,
    oweWork,
    startOwedWork,
    broadcast: undefined,
  };

export type CreateEntityVersionFromBufferResult = Result<
  {
    entityId: SafeId<"entity">;
    entityVersionId: SafeId<"entityVersion">;
    fieldId: SafeId<"field">;
    fileName: string;
    versionNumber: number;
  },
  EntityVersionTargetError | OrganizationFileUsageError
>;

const ENTITY_VERSION_TARGET_MESSAGES = {
  "entity-not-found": "Entity not found",
  "entity-read-only": "Entity is read-only",
  // Only an automatic edit with a SharePoint clearance meets this, and the
  // edit may already be in SharePoint: the caller decides whether to retry.
  "external-link-changed":
    "The document's SharePoint link changed while the edit was saved",
  "current-version-not-found": "Current version not found",
  "current-version-changed":
    "The document changed while edits were being applied; retry against the current version",
  "document-too-large": `Document exceeds the ${FILE_SIZE_LIMIT_BYTES.document}-byte size limit`,
  "edit-session-open":
    "The document has an active edit session. Save and close it where it is open, wait two minutes and retry, or review the change in the open editor.",
  "missing-file-field": "Entity has no file field",
  "source-version-not-found": "Source version not found",
  "target-file-not-found": "The document file changed while edits were applied",
  "unsaved-shared-edit":
    "The shared edit of this document has unsaved changes. Open it, save it as a version, wait two minutes and retry.",
  "workspace-not-active": "The document's matter is archived or unavailable",
} satisfies Record<EntityVersionTargetErrorCode, string>;

/** Why the document's shared edit refuses a version written outside it. */
export const SHARED_EDIT_REFUSAL_MESSAGES = {
  "edit-session-open": ENTITY_VERSION_TARGET_MESSAGES["edit-session-open"],
  "unsaved-shared-edit": ENTITY_VERSION_TARGET_MESSAGES["unsaved-shared-edit"],
} as const;

const messageForStatus = (status: EntityVersionTargetErrorCode): string =>
  ENTITY_VERSION_TARGET_MESSAGES[status];

/** The answer that names the version the document already has. */
const keptVersion = (
  entityId: SafeId<"entity">,
  {
    entityVersionId,
    fieldId,
    fileName,
    versionNumber,
  }: Extract<WriteFileVersionResult, { status: "replayed" }>,
) => ({ entityId, entityVersionId, fieldId, fileName, versionNumber });

/** Persist trusted server-generated bytes through the durable version boundary. */
export const createEntityVersionFromBuffer = async ({
  safeDb: callerDb,
  organizationId,
  workspaceId,
  entityId,
  userId,
  recordAuditEvent,
  buffer,
  fileName: rawFileName,
  mimeType,
  encryption,
  source,
  provenance,
  writePolicy,
  scanWarnings,
  authority,
  afterWrite,
  dependencies = CREATE_ENTITY_VERSION_FROM_BUFFER_DEPENDENCIES,
}: CreateEntityVersionFromBufferInput): Promise<CreateEntityVersionFromBufferResult> => {
  const safeDb = onMatter(callerDb, workspaceId);
  const submittedBytes =
    buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (submittedBytes.byteLength > FILE_SIZE_LIMIT_BYTES.document) {
    return Result.err(
      new EntityVersionTargetError({
        code: "document-too-large",
        message: messageForStatus("document-too-large"),
      }),
    );
  }

  // Server-generated bytes derive from the current version's file, which may
  // itself have arrived stamped. Size and hash below come from these bytes, so
  // the version records what storage actually holds.
  const { bytes } = await storedDocumentBytes(submittedBytes);

  const fileName = sanitizeFilenamePreservingExtension(rawFileName);
  const fileId = dependencies.allocateFileObject();
  const entityVersionId =
    writePolicy.type === "append-derived-file-from-version"
      ? writePolicy.comparisonVersionId
      : createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const sha256Hex = hashSha256Hex(bytes);
  const objectKey = dependencies.createFileKey({
    organizationId,
    workspaceId,
    fileId,
    mimeType,
  });

  const kept = keepsCurrentBytes(writePolicy)
    ? await safeDb(
        async (tx) =>
          await findKeptVersion({
            authority,
            entityId,
            organizationId,
            sha256Hex,
            tx,
            workspaceId,
          }),
      )
    : Result.ok(null);
  if (Result.isOk(kept) && kept.value !== null) {
    return Result.ok(keptVersion(entityId, kept.value));
  }

  const readSavedRooms = async () =>
    REPLACES_OUTSIDE_SHARED_EDITS[writePolicy.type]
      ? await dependencies.readSavedFolioCollabRooms({
          safeDb,
          organizationId,
          workspaceId,
          entityId,
        })
      : Result.ok([]);
  const savedRooms = Result.isError(kept) ? kept : await readSavedRooms();
  if (Result.isError(savedRooms)) {
    throw savedRooms.error;
  }

  // Durably reserve this exact file id before publishing. A hard death after
  // the S3 write can therefore be distinguished from a committed version and
  // cleaned by the bounded scheduler without adding a repair query to every
  // request.
  const reserved = await reserveBufferIntent({
    safeDb,
    organizationId,
    workspaceId,
    userId,
    purpose: "entity_version",
    purposeData: {
      type: "entity_version",
      entityId,
      reservedFileId: fileId,
    },
    fileName,
    mimeType,
    sizeBytes: bytes.byteLength,
    sha256Hex,
  });
  if (Result.isError(reserved)) {
    if (isBufferIntentWorkspaceUnavailableError(reserved.error)) {
      return Result.err(
        new EntityVersionTargetError({
          code: "workspace-not-active",
          message: messageForStatus("workspace-not-active"),
        }),
      );
    }
    throw reserved.error;
  }
  const intent = reserved.value;

  const stopIntentHeartbeat = startBufferIntentHeartbeat({
    safeDb,
    intent,
    telemetry: BUFFER_INTENT_TELEMETRY.entity_version,
  });
  let written: Extract<WriteFileVersionResult, { status: "ok" }>;
  try {
    const cleanupObject = async (): Promise<
      { status: "deleted" } | { status: "failed" }
    > => {
      const cleanup = Result.flatten(
        await Result.tryPromise({
          try: async () =>
            await withTimeout(
              async (signal) =>
                await deleteOrganizationFileWithSignal(objectKey, signal),
              {
                label: "buffer-version-writer-cleanup.delete",
                timeoutMs: BUFFER_INTENT_DELETE_TIMEOUT_MS,
              },
            ),
          catch: (cause) => cause,
        }),
      );
      if (Result.isError(cleanup)) {
        captureError(
          cleanup.error,
          handlerErrorContext("entityversions.cleanupObject.cleanup_error", {
            entityId,
            objectKey,
          }),
        );
        return { status: "failed" };
      }
      return { status: "deleted" };
    };

    try {
      if (!isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")) {
        await withTimeout(
          async (signal) =>
            await putS3ObjectWithSignal(objectKey, bytes, mimeType, signal),
          {
            label: "buffer-version-writer-put",
            timeoutMs: BUFFER_INTENT_WRITE_TIMEOUT_MS,
          },
        );
      } else {
        const fileWrite = await writeOrganizationFile({
          organizationId,
          objectKey,
          sizeBytes: bytes.byteLength,
          content: bytes,
          write: async ({ content, objectKey: checkedObjectKey }) =>
            await withTimeout(
              async (signal) =>
                await putS3ObjectWithSignal(
                  checkedObjectKey,
                  content,
                  mimeType,
                  signal,
                ),
              {
                label: "buffer-version-writer-put",
                timeoutMs: BUFFER_INTENT_WRITE_TIMEOUT_MS,
              },
            ),
        });
        if (Result.isError(fileWrite)) {
          await cleanupObject();
          return Result.err(fileWrite.error);
        }
      }
    } catch (error) {
      // A timeout or connection failure can be ambiguous: object storage may
      // publish after the immediate delete completes. Keep the intent
      // recoverable so later sweeps remove any late publication; the
      // heartbeat stops in finally below.
      await cleanupObject();
      throw error;
    }

    // `safeDb` cannot distinguish a callback failure (which necessarily rolls
    // back) from a lost COMMIT acknowledgement (which may already be durable).
    // The intent is finalized atomically with the version. Track whether that
    // durable reference was prepared so ambiguous acknowledgements preserve the
    // object; a rolled-back intent remains recoverable by the bounded janitor.
    const transactionState = { durableReferencePrepared: false };
    const writeResult = await safeDb(async (tx) => {
      // The version writer rechecks a delayed actor's authority first, before
      // its document and matter locks.
      const versionWriteResult = await dependencies.writeFileVersion({
        tx,
        authority,
        organizationId,
        workspaceId,
        entityId,
        userId,
        recordAuditEvent,
        entityVersionId,
        fieldId,
        fileId,
        fileName,
        mimeType,
        encryption,
        sizeBytes: bytes.byteLength,
        sha256Hex,
        source,
        provenance,
        writePolicy,
        savedRooms: savedRooms.value,
        scanWarnings,
        afterWrite: async (result) => {
          const finalizedResult = {
            type: "entity_version" as const,
            entityId,
            entityVersionId,
            versionNumber: result.versionNumber,
            fileId,
            fileName: result.fileName,
          };
          // audit: skip — intent bookkeeping is atomic with the audited entity
          // and version mutations performed by writeFileVersion.
          const rows = await tx
            .update(pendingUploads)
            .set({
              status: "finalized",
              finalizedResult,
              finalizedAt: new Date(),
            })
            .where(
              and(
                eq(pendingUploads.id, intent.id),
                eq(pendingUploads.status, "scanning"),
                eq(pendingUploads.claimedByRequestId, intent.claimRequestId),
              ),
            )
            .returning({ id: pendingUploads.id });
          if (!rows.at(0)) {
            panic("Buffer version intent finalize returned no row");
          }
          if (afterWrite !== undefined) {
            await afterWrite(tx, result);
          }
        },
      });
      if (versionWriteResult.status === "ok") {
        // Durable extraction request, committed with the version that owns the
        // file. The post-commit call below only accelerates the queue handoff,
        // so it pins the same file property and resolves the same source.
        await dependencies.requestNativeExtractionRun({
          entityId,
          filePropertyId: versionWriteResult.filePropertyId,
          tx,
        });
        await dependencies.enqueueEntitySearchRepairs(tx, [entityId]);
        await dependencies.oweWork(tx, {
          kind: "version_diff",
          sourceId: entityVersionId,
          organizationId,
          payload: {
            entityId,
            versionId: entityVersionId,
            workspaceId,
            userId,
          },
        });
      }
      // Set last, after every fallible write in this transaction: the flag
      // means a committed row may reference the object, so cleanup must be
      // skipped. A throw before this point rolls the transaction back, leaving
      // nothing to reference the object, and the caller's cleanup should run.
      transactionState.durableReferencePrepared =
        versionWriteResult.status === "ok";
      return versionWriteResult;
    });
    if (Result.isError(writeResult)) {
      if (
        !transactionState.durableReferencePrepared &&
        (await cleanupObject()).status === "deleted"
      ) {
        await abandonBufferIntent({
          safeDb,
          intent,
          reason: "Server-generated version transaction failed",
          telemetry: BUFFER_INTENT_TELEMETRY.entity_version,
        });
      }
      throw writeResult.error;
    }
    const writeOutcome = writeResult.value;

    if (writeOutcome.status !== "ok") {
      if ((await cleanupObject()).status === "deleted") {
        await abandonBufferIntent({
          safeDb,
          intent,
          reason: `Server-generated version rejected: ${writeOutcome.status}`,
          telemetry: BUFFER_INTENT_TELEMETRY.entity_version,
        });
      }
      if (writeOutcome.status === "replayed") {
        return Result.ok(keptVersion(entityId, writeOutcome));
      }
      return Result.err(
        new EntityVersionTargetError({
          code: writeOutcome.status,
          message: messageForStatus(writeOutcome.status),
        }),
      );
    }
    written = writeOutcome;
  } finally {
    await stopIntentHeartbeat();
  }

  // recovered-by: documentProcessing.dispatchNativeExtraction
  detached(
    async () =>
      dependencies
        .processExtraction(entityId, {
          filePropertyId: written.filePropertyId,
        })
        .catch((error: unknown) => {
          captureError(
            error,
            handlerErrorContext("entityVersionBuffer.processExtraction", {
              entityId,
            }),
          );
        }),
    "create-entity-version-from-buffer.process-extraction",
  );
  afterCommit(() => {
    // recovered-by: search.repairProjections
    detached(
      async () =>
        dependencies
          .flushEntitySearchRepairs([entityId])
          .catch(
            createErrorCapture(
              handlerErrorContext("entityVersionBuffer.flushSearch"),
            ),
          ),
      "create-entity-version-from-buffer.flush-entity-search-repairs",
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
          .catch((error: unknown) => {
            captureError(
              error,
              handlerErrorContext("entityVersionBuffer.enqueuePdfDerivative", {
                entityId,
                fieldId,
                mimeType,
              }),
            );
          }),
      "create-entity-version-from-buffer.enqueue-pdf-derivative-or-mark-failed",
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
          .catch((error: unknown) => {
            captureError(
              error,
              handlerErrorContext("entityVersionBuffer.enqueueThumbnail", {
                entityId,
                fieldId,
                mimeType,
              }),
            );
          }),
      "create-entity-version-from-buffer.enqueue-image-thumbnail-or-mark-failed",
    );
  });
  dependencies.startOwedWork(versionDiffWork, { sourceId: entityVersionId });
  broadcastWorkspaceResourceUpdated(
    workspaceId,
    resourceRef({ type: RESOURCE_TYPE.ENTITY, id: entityId }),
    dependencies.broadcast,
  );

  return Result.ok({
    entityId,
    entityVersionId,
    fieldId,
    fileName: written.fileName,
    versionNumber: written.versionNumber,
  });
};
