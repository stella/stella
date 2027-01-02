/** Presigned-upload transport for creating a new entity file version. */
import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import type { SafeDb } from "@/api/db/safe-db-types";
import type {
  PendingUploadFinalizedResult,
  PendingUploadPurposeData,
} from "@/api/db/schema";
import { pendingUploads } from "@/api/db/schema";
import { captureError, detached } from "@/api/lib/analytics/capture";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockObjectCleanupIntentsForWriter,
  retirePublishedObjectCleanupIntentsInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";
import { withAggregateParentBatch } from "@/api/lib/db/aggregate-lock";
import { UPLOAD_DOCUMENT_SOURCE } from "@/api/lib/document-source";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { SHARED_EDIT_REFUSAL_MESSAGES } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { versionDiffWork } from "@/api/lib/entity-versions/version-diff-work";
import { writeFileVersion } from "@/api/lib/entity-versions/write-file-version";
import type { WriteFileVersionResult } from "@/api/lib/entity-versions/write-file-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  enqueueImageThumbnailOrMarkFailed,
  enqueuePdfDerivativeOrMarkFailed,
  startFileDerivativeAfterCommit,
} from "@/api/lib/file-derivative-queue";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import {
  detectFileEncryption,
  uploadFileEncryption,
} from "@/api/lib/files/detect-file-encryption";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { createFileKey } from "@/api/lib/files/utils";
import { readSavedFolioCollabRooms } from "@/api/lib/folio-collab-rooms";
import { oweWork, startOwedWork } from "@/api/lib/idempotency/owed-work";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import {
  processExtraction,
  requestNativeExtractionRun,
} from "@/api/lib/search/process-extraction";
import {
  flushEntitySearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import type { PromotedUploadObject } from "@/api/lib/uploads/promote-tmp-object";
import { finalizeErr, finalizeOk } from "@/api/lib/uploads/runtime";
import type { UploadFinalizeError } from "@/api/lib/uploads/runtime";

const VERSION_CONFLICT = {
  status: 409,
  code: "version_conflict",
  message: "Reload the latest document and start the upload again.",
} as const;

export type ValidateEntityVersionProps = {
  expectedCurrentVersionId?: SafeId<"entityVersion"> | undefined;
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
};

/**
 * Refuse to mint a presigned URL for an invalid or read-only target.
 *
 * @yields Safe database errors to the parent safe handler.
 */
export const validateEntityVersion = async function* ({
  expectedCurrentVersionId,
  safeDb,
  workspaceId,
  entityId,
}: ValidateEntityVersionProps) {
  const entity = yield* Result.await(
    safeDb((tx) =>
      tx.query.entities.findFirst({
        where: {
          id: { eq: entityId },
          workspaceId: { eq: workspaceId },
        },
        columns: { currentVersionId: true, readOnly: true },
      }),
    ),
  );
  if (!entity?.currentVersionId) {
    return Result.err(
      new HandlerError({ status: 404, message: "Entity not found" }),
    );
  }
  if (entity.readOnly) {
    return Result.err(
      new HandlerError({ status: 409, message: "Entity is read-only" }),
    );
  }
  if (
    expectedCurrentVersionId !== undefined &&
    expectedCurrentVersionId !== entity.currentVersionId
  ) {
    return Result.err(new HandlerError(VERSION_CONFLICT));
  }
  return Result.ok(entity.currentVersionId);
};

export type FinalizeEntityVersionProps = {
  safeDb: SafeDb;
  recordAuditEvent: AuditRecorder;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  fileBuffer: ArrayBuffer;
  declaredName: string;
  declaredMime: string;
  declaredSize: number;
  declaredSha256Hex: string;
  purposeData: Extract<PendingUploadPurposeData, { type: "entity_version" }>;
  /** The staged upload as scanned, before reference removal. */
  scanned: ScannedFile;
  scanWarnings: string[] | undefined;
  uploadId: SafeId<"pendingUpload">;
  claimRequestId: string;
  promoteTmpObject: (
    finalKey: string,
  ) => Promise<Result<PromotedUploadObject, UploadFinalizeError>>;
};

const versionWriteRejection = (
  status: Exclude<WriteFileVersionResult["status"], "ok">,
) => {
  if (status === "entity-not-found" || status === "current-version-not-found") {
    return finalizeErr({
      status: 404,
      message:
        status === "entity-not-found"
          ? "Entity not found"
          : "Current version not found",
      rejectReason: status,
    });
  }
  if (status === "current-version-changed") {
    return finalizeErr({
      ...VERSION_CONFLICT,
      rejectReason: "current-version-changed",
    });
  }
  if (status === "entity-read-only") {
    return finalizeErr({
      status: 409,
      message: "Entity is read-only",
      rejectReason: status,
    });
  }
  if (status === "edit-session-open" || status === "unsaved-shared-edit") {
    const message = SHARED_EDIT_REFUSAL_MESSAGES[status];
    return finalizeErr({
      status: 409,
      code: "edit_session_open",
      message,
      // A repeated finalize answers with the stored reason.
      rejectReason: message,
    });
  }
  return finalizeErr({
    status: 400,
    message: "Entity has no file field",
    rejectReason: status,
  });
};

const EXTRACTION_KEY = "entityVersion.processExtraction";
const THUMBNAIL_KEY = "entityVersion.enqueueThumbnail";
const PDF_KEY = "entityVersion.enqueuePdfDerivative";

type VersionFollowUpWork = Parameters<
  typeof enqueuePdfDerivativeOrMarkFailed
>[0] & {
  versionId: SafeId<"entityVersion">;
};

/** Work a promoted version starts after commit; none of it blocks the upload. */
const startVersionFollowUpWork = ({
  versionId,
  ...file
}: VersionFollowUpWork) => {
  const { entityId, fieldId, mimeType } = file;
  // A file without a native parser has no run to hand over: its search repair
  // and the document worker's structure census read the version themselves.
  // recovered-by: documentProcessing.dispatchNativeExtraction
  detached(
    async () =>
      processExtraction(entityId).catch((error: unknown) => {
        captureError(error, handlerErrorContext(EXTRACTION_KEY, { entityId }));
      }),
    "entity-version.process-extraction",
  );
  const fileContext = { entityId, fieldId, mimeType };
  startFileDerivativeAfterCommit({
    enqueue: enqueuePdfDerivativeOrMarkFailed,
    file,
    context: handlerErrorContext(PDF_KEY, fileContext),
  });
  startFileDerivativeAfterCommit({
    enqueue: enqueueImageThumbnailOrMarkFailed,
    file,
    context: handlerErrorContext(THUMBNAIL_KEY, fileContext),
  });
  startOwedWork(versionDiffWork, { sourceId: versionId });
};

type DetectVersionEncryptionOptions = Pick<
  FinalizeEntityVersionProps,
  "declaredMime" | "declaredSize" | "scanned"
>;

const detectVersionEncryption = async ({
  declaredMime,
  declaredSize,
  scanned,
}: DetectVersionEncryptionOptions) =>
  uploadFileEncryption(
    await detectFileEncryption({ mimeType: declaredMime, scanned }),
    handlerErrorContext("entityVersion.detectEncryption", {
      mimeType: declaredMime,
      sizeBytes: String(declaredSize),
    }),
  );

/**
 * Promote the staged object, then join the canonical version transaction. The
 * pending-upload FSM transition is supplied as writeFileVersion's afterWrite
 * hook so it commits atomically with the entity/version audit rows.
 *
 * @yields Safe database errors to the parent finalize handler.
 */
export const finalizeEntityVersion = async function* ({
  safeDb,
  recordAuditEvent,
  organizationId,
  workspaceId,
  userId,
  declaredName,
  declaredMime,
  declaredSize,
  declaredSha256Hex,
  purposeData,
  scanned,
  scanWarnings,
  uploadId,
  claimRequestId,
  promoteTmpObject,
}: FinalizeEntityVersionProps) {
  const { entityId, expectedCurrentVersionId } = purposeData;
  if (!expectedCurrentVersionId) {
    return versionWriteRejection("current-version-changed");
  }
  const fileName = sanitizeFilename(declaredName);
  // The new bytes decide the attribute: a version is a different file from
  // the one it replaces, and may be encrypted when that one was not.
  const encryption = await detectVersionEncryption({
    declaredMime,
    declaredSize,
    scanned,
  });
  if (encryption === null) {
    return finalizeErr({
      status: 422,
      message: "Failed to open PDF: file appears corrupted",
      rejectReason: "pdf-open-failed",
    });
  }
  const fileId = allocateFileObject();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const finalKey = createFileKey({
    organizationId,
    workspaceId,
    fileId,
    mimeType: declaredMime,
  });

  const savedRooms = yield* Result.await(
    readSavedFolioCollabRooms({
      safeDb,
      organizationId,
      workspaceId,
      entityId,
    }),
  );
  const promoted = await promoteTmpObject(finalKey);
  if (Result.isError(promoted)) {
    return promoted;
  }

  try {
    let finalized:
      | Extract<PendingUploadFinalizedResult, { type: "entity_version" }>
      | undefined;
    const writeResultResult = await safeDb(async (tx) => {
      await withAggregateParentBatch({
        tx,
        organizationIds: [],
        workspaceIds: [workspaceId],
        mode: "no key update",
      });
      const claimRows = await tx
        .select({ id: pendingUploads.id })
        .from(pendingUploads)
        .where(
          and(
            eq(pendingUploads.id, uploadId),
            eq(pendingUploads.userId, userId),
            eq(pendingUploads.workspaceId, workspaceId),
            eq(pendingUploads.status, "scanning"),
            eq(pendingUploads.claimedByRequestId, claimRequestId),
          ),
        )
        .limit(1)
        .for("update");
      if (!claimRows.at(0)) {
        return { status: "upload-claim-lost" as const };
      }

      const versionResult = await writeFileVersion({
        authority: CALLER_AUTHORIZED,
        tx,
        organizationId,
        workspaceId,
        entityId,
        userId,
        recordAuditEvent,
        entityVersionId,
        fieldId,
        fileId,
        fileName,
        mimeType: declaredMime,
        encryption,
        sizeBytes: declaredSize,
        sha256Hex: declaredSha256Hex,
        source: purposeData.importSource ?? UPLOAD_DOCUMENT_SOURCE,
        writePolicy: {
          type: "replace-current-file-from-version",
          uploaded: true,
          expectedPropertyId: purposeData.expectedPropertyId,
          expectedCurrentVersionId,
        },
        savedRooms,
        scanWarnings,
        afterWrite: async ({ fileName: storedFileName, versionNumber }) => {
          await lockObjectCleanupIntentsForWriter(tx, [
            promoted.value.intentId,
          ]);
          finalized = {
            type: "entity_version",
            entityId,
            entityVersionId,
            versionNumber,
            fileId,
            fileName: storedFileName,
          };
          // audit: skip — FSM bookkeeping; entity/version events are recorded
          // by writeFileVersion in this same transaction.
          await tx
            .update(pendingUploads)
            .set({
              status: "finalized",
              finalizedResult: finalized,
              finalizedAt: new Date(),
            })
            .where(
              and(
                eq(pendingUploads.id, uploadId),
                eq(pendingUploads.userId, userId),
                eq(pendingUploads.workspaceId, workspaceId),
                eq(pendingUploads.status, "scanning"),
                eq(pendingUploads.claimedByRequestId, claimRequestId),
              ),
            );
        },
      });
      if (versionResult.status === "ok") {
        await retirePublishedObjectCleanupIntentsInTransaction({
          tx,
          intentIds: [promoted.value.intentId],
        });
        // Durable extraction request, committed with the version that owns the
        // file. The post-promote call below only accelerates the queue handoff,
        // so it resolves the same source file: no property pin, same as there.
        await requestNativeExtractionRun({ entityId, tx });
        await enqueueEntitySearchRepairs(tx, [entityId]);
        await oweWork(tx, {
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
      return versionResult;
    });
    const writeResult = yield* writeResultResult;

    if (writeResult.status === "upload-claim-lost") {
      return finalizeErr({
        status: 409,
        message: "Upload finalization claim was lost",
        rejectReason: "claim-lost",
      });
    }

    if (writeResult.status !== "ok") {
      return versionWriteRejection(writeResult.status);
    }

    const finalizedResult =
      finalized ??
      panic("Entity version write completed without finalize result");
    flushSearchRepairsAfterCommit({
      flush: flushEntitySearchRepairs,
      ids: [entityId],
      context: handlerErrorContext("entityVersion.flushSearch"),
    });
    const afterPromote = () => {
      startVersionFollowUpWork({
        encrypted: encryption.encrypted,
        entityId,
        fieldId,
        mimeType: declaredMime,
        organizationId,
        userId,
        workspaceId,
        versionId: entityVersionId,
      });
      broadcastWorkspaceResourceUpdated(
        workspaceId,
        resourceRef({ type: RESOURCE_TYPE.ENTITY, id: entityId }),
      );
    };

    return finalizeOk({ finalizedResult, finalKey, afterPromote });
  } finally {
    await promoted.value.cleanup();
  }
};
