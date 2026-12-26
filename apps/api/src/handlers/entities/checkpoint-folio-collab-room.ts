import { Result, UnhandledException } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { folioCollabSnapshotCounterSchema } from "@stll/api-contract/folio-collab";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  folioCollabRooms,
} from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  cleanupObjectAfterWriter,
  lockActiveWorkspaceForBufferIntent,
  lockObjectCleanupIntentsForWriter,
  reserveObjectCleanupIntent,
  retirePublishedObjectCleanupIntentsInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import {
  presignDocxDownloadFromFileId,
  readVersionDocxTarget,
} from "@/api/lib/entity-versions/desktop-edit-session-utils";
import { validateDesktopEditFileBuffer } from "@/api/lib/entity-versions/validate-desktop-edit-file-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanFile } from "@/api/lib/file-scan/scan";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import { materializeRoomOverScannedDocx } from "@/api/lib/files/folio-collab-room-materialization";
import {
  organizationFileUsageHandlerError,
  writeOrganizationFile,
} from "@/api/lib/files/organization-file-usage";
import { createFileKey } from "@/api/lib/files/utils";
import {
  FOLIO_COLLAB_CHECKPOINT_MAX_BYTES,
  FOLIO_COLLAB_SNAPSHOT_MAX_BYTES,
} from "@/api/lib/folio-collab-room-contract";
import { loadFolioCollabSnapshotBytes } from "@/api/lib/folio-collab-rooms";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  S3_OBJECT_WRITE_CERTAINTY,
  writeS3ObjectWithRetry,
} from "@/api/lib/s3";
import type {
  S3ObjectWriteCertainty,
  S3ObjectWriteOwnership,
} from "@/api/lib/s3";
import { callerDownloadSource } from "@/api/lib/s3-presign";
import type { SyntheticSessionAuthorityReader } from "@/api/lib/synthetic-principal/session-authority";

export const hashFolioCollabCheckpoint = (
  checkpointBytes: Uint8Array,
): string => hashSha256Hex(checkpointBytes);

const CHECKPOINT_CLEANUP_GRACE_MS = 60_000;

const checkpointFolioCollabRoomBodySchema = v.object({
  expectedGeneration: folioCollabSnapshotCounterSchema,
  expectedSnapshotRevision: folioCollabSnapshotCounterSchema,
  roomId: resourceIdSchema("folioCollabRoom"),
});

type FolioCollabSnapshotCut = {
  baseVersionId: SafeId<"entityVersion">;
  generation: number;
  snapshotFileId: SafeId<"userFile">;
  snapshotRevision: number;
  snapshotUpdatedAt: Date | null;
};

export const matchesFolioCollabSnapshotCut = ({
  current,
  materialized,
}: {
  current: FolioCollabSnapshotCut;
  materialized: FolioCollabSnapshotCut;
}) =>
  current.baseVersionId === materialized.baseVersionId &&
  current.generation === materialized.generation &&
  current.snapshotFileId === materialized.snapshotFileId &&
  current.snapshotRevision === materialized.snapshotRevision &&
  current.snapshotUpdatedAt?.getTime() ===
    materialized.snapshotUpdatedAt?.getTime();

/**
 * Store a checkpoint object. A ledger refusal keeps its client status; only an
 * unmetered write failure is an unhandled error.
 */
export const writeFolioCollabCheckpointObject = async ({
  checkpointBytes,
  checkpointKey,
  fileUsageDb,
  organizationId,
  ownership,
}: {
  ownership: S3ObjectWriteOwnership;
  checkpointBytes: Uint8Array;
  checkpointKey: string;
  fileUsageDb?: Parameters<typeof writeOrganizationFile>[0]["db"];
  organizationId: SafeId<"organization">;
}): Promise<
  Result<
    S3ObjectWriteCertainty,
    HandlerError<409 | 413 | 503> | UnhandledException
  >
> =>
  !isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")
    ? await Result.tryPromise({
        try: async () =>
          await writeS3ObjectWithRetry(
            {
              contentType: DOCX_MIME_TYPE,
              data: checkpointBytes,
              key: checkpointKey,
            },
            ownership,
          ),
        catch: (cause) => new UnhandledException({ cause }),
      })
    : Result.mapError(
        await writeOrganizationFile({
          organizationId,
          objectKey: checkpointKey,
          sizeBytes: checkpointBytes.byteLength,
          content: checkpointBytes,
          write: async ({ content, objectKey }) =>
            await writeS3ObjectWithRetry(
              {
                contentType: DOCX_MIME_TYPE,
                data: content,
                key: objectKey,
              },
              ownership,
            ),
          ...(fileUsageDb ? { db: fileUsageDb } : {}),
        }),
        organizationFileUsageHandlerError,
      );

type StoreRoomCheckpointOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  roomId: SafeId<"folioCollabRoom">;
  /** The stored state the checkpoint was made from. */
  materialized: FolioCollabSnapshotCut;
  cleanupIntentId: SafeId<"pendingUpload">;
  checkpoint: Pick<
    typeof folioCollabRooms.$inferSelect,
    | "docxCheckpointFileId"
    | "docxCheckpointScanWarnings"
    | "docxCheckpointSha256Hex"
    | "docxCheckpointSnapshotSha256Hex"
    | "docxCheckpointSizeBytes"
    | "docxCheckpointUpdatedAt"
  >;
  recordAuditEvent: AuditRecorder;
};

/** Points the room to its new checkpoint; false when the room moved on. */
export const storeRoomCheckpoint = async (
  tx: Transaction,
  {
    organizationId,
    workspaceId,
    roomId,
    materialized,
    cleanupIntentId,
    checkpoint,
    recordAuditEvent,
  }: StoreRoomCheckpointOptions,
): Promise<boolean> => {
  await lockActiveWorkspaceForBufferIntent({
    tx,
    workspaceId,
    organizationId,
    mode: "key share",
  });
  const rooms = await tx
    .select({
      baseVersionId: folioCollabRooms.baseVersionId,
      checkpointFileId: folioCollabRooms.docxCheckpointFileId,
      checkpointSha256Hex: folioCollabRooms.docxCheckpointSha256Hex,
      checkpointUpdatedAt: folioCollabRooms.docxCheckpointUpdatedAt,
      generation: folioCollabRooms.generation,
      snapshotFileId: folioCollabRooms.yjsSnapshotFileId,
      snapshotRevision: folioCollabRooms.yjsSnapshotRevision,
      snapshotUpdatedAt: folioCollabRooms.yjsSnapshotUpdatedAt,
    })
    .from(folioCollabRooms)
    .where(
      and(
        eq(folioCollabRooms.id, roomId),
        eq(folioCollabRooms.workspaceId, workspaceId),
      ),
    )
    .limit(1)
    .for("update");
  const room = rooms.at(0);
  if (
    !room ||
    !matchesFolioCollabSnapshotCut({ current: room, materialized })
  ) {
    return false;
  }
  await lockObjectCleanupIntentsForWriter(tx, [cleanupIntentId]);

  await tx
    .update(folioCollabRooms)
    .set({
      docxCheckpointFileId: checkpoint.docxCheckpointFileId,
      docxCheckpointScanWarnings: checkpoint.docxCheckpointScanWarnings,
      docxCheckpointSha256Hex: checkpoint.docxCheckpointSha256Hex,
      docxCheckpointSnapshotSha256Hex:
        checkpoint.docxCheckpointSnapshotSha256Hex,
      docxCheckpointSizeBytes: checkpoint.docxCheckpointSizeBytes,
      docxCheckpointUpdatedAt: checkpoint.docxCheckpointUpdatedAt,
    })
    .where(
      and(
        eq(folioCollabRooms.id, roomId),
        eq(folioCollabRooms.workspaceId, workspaceId),
        eq(folioCollabRooms.generation, materialized.generation),
        eq(folioCollabRooms.yjsSnapshotRevision, materialized.snapshotRevision),
      ),
    );
  if (room.checkpointUpdatedAt !== null) {
    await tx.insert(bufferObjectCleanupIntents).values({
      id: createSafeId<"pendingUpload">(),
      nextAttemptAt: new Date(
        Temporal.Now.instant().epochMilliseconds + CHECKPOINT_CLEANUP_GRACE_MS,
      ),
      objectKey: createFileKey({
        fileId: room.checkpointFileId,
        mimeType: DOCX_MIME_TYPE,
        organizationId,
        workspaceId,
      }),
      organizationId,
      status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
      workspaceId,
    });
  }
  await retirePublishedObjectCleanupIntentsInTransaction({
    intentIds: [cleanupIntentId],
    tx,
  });
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.FOLIO_COLLAB_ROOM,
    resourceId: roomId,
    changes: {
      checkpointSha256Hex: {
        old: room.checkpointSha256Hex,
        new: checkpoint.docxCheckpointSha256Hex,
      },
    },
  });
  return true;
};

const checkpointFolioCollabRoomConfig = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason: "Processes collaboration content without returning stored files.",
  },
  body: checkpointFolioCollabRoomBodySchema,
  permissions: { entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "session_token_exchange" },
} satisfies WorkspaceHandlerConfig;

type CheckpointFolioCollabRoomResult = {
  checkpointedAt: string;
  downloadUrl: string;
  generation: number;
  sha256Hex: string;
};

type CheckpointFolioCollabRoomHandler = Parameters<
  typeof createSafeHandler<
    typeof checkpointFolioCollabRoomConfig,
    CheckpointFolioCollabRoomResult
  >
>[1];

type CheckpointFolioCollabRoomContext =
  Parameters<CheckpointFolioCollabRoomHandler>[0];

const checkpointFolioCollabRoomHandler = async function* (
  {
    body: { expectedGeneration, expectedSnapshotRevision, roomId },
    recordAuditEvent,
    request,
    safeDb,
    session,
    user,
    workspaceId,
  }: CheckpointFolioCollabRoomContext,
  readSessionAuthority: SyntheticSessionAuthorityReader,
) {
  const target = yield* Result.await(
    safeDb(async (tx) => {
      const rooms = await tx
        .select({
          baseVersionId: folioCollabRooms.baseVersionId,
          sourceVersionId: folioCollabRooms.sourceVersionId,
          entityId: folioCollabRooms.entityId,
          fileName: folioCollabRooms.fileName,
          generation: folioCollabRooms.generation,
          propertyId: folioCollabRooms.propertyId,
          seedState: folioCollabRooms.seedState,
          snapshotFileId: folioCollabRooms.yjsSnapshotFileId,
          snapshotRevision: folioCollabRooms.yjsSnapshotRevision,
          snapshotSizeBytes: folioCollabRooms.yjsSnapshotSizeBytes,
          snapshotUpdatedAt: folioCollabRooms.yjsSnapshotUpdatedAt,
        })
        .from(folioCollabRooms)
        .where(
          and(
            eq(folioCollabRooms.id, roomId),
            eq(folioCollabRooms.workspaceId, workspaceId),
          ),
        )
        .limit(1);
      const room = rooms.at(0);
      if (!room) {
        return null;
      }
      const sourceFile = await readVersionDocxTarget({
        entityVersionId: room.sourceVersionId,
        propertyId: room.propertyId,
        tx,
        workspaceId,
      });
      return { room, sourceFile };
    }),
  );

  if (!target) {
    return Result.err(
      new HandlerError({
        status: 404,
        message: "Collaborative editing room not found.",
      }),
    );
  }
  if (target.room.generation !== expectedGeneration) {
    return Result.err(
      new HandlerError({
        code: "folio_collab_generation_changed",
        status: 409,
        message: "Collaborative room generation changed.",
      }),
    );
  }
  if (target.room.snapshotRevision !== expectedSnapshotRevision) {
    return Result.err(
      new HandlerError({
        code: "folio_collab_snapshot_revision_changed",
        status: 428,
        message: "Collaborative snapshot revision changed.",
      }),
    );
  }
  if (
    target.room.seedState !== "seeded" ||
    target.room.snapshotUpdatedAt === null ||
    target.room.snapshotSizeBytes === null
  ) {
    return Result.err(
      new HandlerError({
        status: 409,
        message: "Collaborative room has no durable document snapshot.",
      }),
    );
  }
  if (!target.sourceFile) {
    return Result.err(
      new HandlerError({
        status: 409,
        message: "Collaborative room source file is no longer available.",
      }),
    );
  }
  if (target.room.snapshotSizeBytes > FOLIO_COLLAB_SNAPSHOT_MAX_BYTES) {
    return Result.err(
      new HandlerError({
        status: 413,
        message: "Collaborative snapshot is too large.",
      }),
    );
  }

  const sourceKey = createFileKey({
    fileId: target.sourceFile.id,
    mimeType: DOCX_MIME_TYPE,
    organizationId: session.activeOrganizationId,
    workspaceId,
  });
  const snapshotScopedDb: ScopedDb = async (operation) => {
    const result = await safeDb(operation);
    return result.unwrap("Folio collaboration snapshot read failed");
  };
  const [sourceDocx, snapshotResult] = await Promise.all([
    readStoredFile({
      key: sourceKey,
      mimeType: DOCX_MIME_TYPE,
      signal: request.signal,
    }),
    loadFolioCollabSnapshotBytes({
      organizationId: session.activeOrganizationId,
      roomId,
      scopedDb: snapshotScopedDb,
      workspaceId,
    }),
  ]);
  if (Result.isError(snapshotResult)) {
    return Result.err(snapshotResult.error);
  }
  const persisted = snapshotResult.value;
  if (
    persisted === null ||
    persisted.snapshot.loadOutcome === "rematerialize-from-docx" ||
    persisted.snapshot.snapshotBytes === null
  ) {
    return Result.err(
      new HandlerError({
        code: "folio_collab_generation_changed",
        status: 409,
        message: "Collaborative room is reopening from its saved document.",
      }),
    );
  }
  const materializedResult = await materializeRoomOverScannedDocx({
    source: sourceDocx,
    yjsUpdate: persisted.snapshot.snapshotBytes,
  });
  if (Result.isError(materializedResult)) {
    return Result.err(
      new HandlerError({
        code: "folio_collab_room_unreadable",
        status: 409,
        message: "Collaborative room could not be saved from its journal.",
        cause: materializedResult.error,
      }),
    );
  }
  const materialized = materializedResult.value;
  if (materialized.byteLength > FOLIO_COLLAB_CHECKPOINT_MAX_BYTES) {
    return Result.err(
      new HandlerError({
        status: 413,
        message: "Materialized collaboration checkpoint is too large.",
      }),
    );
  }

  const validation = await validateDesktopEditFileBuffer({
    buffer: materialized,
    fileType: "docx",
  });
  if (!validation.valid) {
    return Result.err(
      new HandlerError({
        status: 422,
        message: `File validation failed: ${validation.error}`,
      }),
    );
  }
  const scanResult = await scanFile({
    buffer: new Uint8Array(materialized),
    declaredMimeType: DOCX_MIME_TYPE,
    fileName: target.room.fileName,
  });
  if (Result.isError(scanResult)) {
    return Result.err(
      new HandlerError({
        status: 422,
        message: "File security scan failed.",
      }),
    );
  }
  if (scanResult.value.verdict === "reject") {
    return Result.err(
      new HandlerError({
        status: 422,
        message: "File security scan rejected the checkpoint.",
      }),
    );
  }
  const scanWarnings =
    scanResult.value.verdict === "warn"
      ? scanResult.value.findings
          .filter(({ severity }) => severity === "warn")
          .map(({ message }) => message)
      : null;
  const checkpointBytes = new Uint8Array(materialized);
  const sha256Hex = hashFolioCollabCheckpoint(checkpointBytes);
  const nextFileId = createSafeId<"userFile">();
  const checkpointKey = createFileKey({
    fileId: nextFileId,
    mimeType: DOCX_MIME_TYPE,
    organizationId: session.activeOrganizationId,
    workspaceId,
  });
  const cleanupIntentId = yield* Result.await(
    reserveObjectCleanupIntent({
      objectKey: checkpointKey,
      organizationId: session.activeOrganizationId,
      safeDb,
      workspaceId,
    }),
  );
  // Keeps the object when the room already points to it.
  const discardCheckpoint = async (
    writeCertainty: S3ObjectWriteCertainty,
  ): Promise<void> => {
    const cleanup = await cleanupObjectAfterWriter({
      deleteObject: async () => {
        const deleted = Result.flatten(
          await Result.tryPromise({
            try: async () =>
              await deleteOrganizationFileWithSignal(
                checkpointKey,
                AbortSignal.timeout(10_000),
              ),
            catch: (cause) => cause,
          }),
        );
        if (Result.isError(deleted)) {
          captureError(
            deleted.error,
            handlerErrorContext("entities.discardCheckpoint.cleanup_error", {
              roomId,
              storageKey: checkpointKey,
            }),
          );
        }
        return Result.isOk(deleted);
      },
      intentId: cleanupIntentId,
      safeDb,
      writeState: writeCertainty,
    });
    if (Result.isError(cleanup)) {
      captureError(
        cleanup.error,
        handlerErrorContext("entities.discardCheckpoint.settlement_error", {
          roomId,
          storageKey: checkpointKey,
        }),
      );
    }
  };
  const written = await writeFolioCollabCheckpointObject({
    ownership: { type: "cleanup-intent", intent: cleanupIntentId },
    checkpointBytes,
    checkpointKey,
    organizationId: session.activeOrganizationId,
  });
  if (Result.isError(written)) {
    await discardCheckpoint(S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN);
    return Result.err(written.error);
  }
  const writeCertainty = written.value;

  const checkpointedAt = new Date();
  const storedResult = await safeDb(
    async (tx) =>
      await storeRoomCheckpoint(tx, {
        organizationId: session.activeOrganizationId,
        workspaceId,
        roomId,
        materialized: target.room,
        cleanupIntentId,
        checkpoint: {
          docxCheckpointFileId: nextFileId,
          docxCheckpointScanWarnings: scanWarnings,
          docxCheckpointSha256Hex: sha256Hex,
          docxCheckpointSnapshotSha256Hex: persisted.rawSnapshotSha256Hex,
          docxCheckpointSizeBytes: checkpointBytes.byteLength,
          docxCheckpointUpdatedAt: checkpointedAt,
        },
        recordAuditEvent,
      }),
  );
  if (Result.isError(storedResult)) {
    await discardCheckpoint(writeCertainty);
    return Result.err(storedResult.error);
  }
  const stored = storedResult.value;

  if (!stored) {
    await discardCheckpoint(writeCertainty);
    return Result.err(
      new HandlerError({
        code: "folio_collab_checkpoint_changed",
        status: 409,
        message:
          "Collaborative document changed while its checkpoint was created.",
      }),
    );
  }

  const downloadUrl = yield* Result.await(
    safeDb(
      async () =>
        await presignDocxDownloadFromFileId({
          readSessionAuthority,
          source: callerDownloadSource(session),
          userId: user.id,
          fileId: nextFileId,
          fileName: target.room.fileName,
          organizationId: session.activeOrganizationId,
          workspaceId,
        }),
    ),
  );
  return Result.ok({
    checkpointedAt: checkpointedAt.toISOString(),
    downloadUrl,
    generation: expectedGeneration,
    sha256Hex,
  });
};

export const createCheckpointFolioCollabRoom = (
  readSessionAuthority: SyntheticSessionAuthorityReader,
) =>
  createSafeHandler(
    checkpointFolioCollabRoomConfig,
    async function* (context): ReturnType<CheckpointFolioCollabRoomHandler> {
      return yield* checkpointFolioCollabRoomHandler(
        context,
        readSessionAuthority,
      );
    },
  );

const checkpointFolioCollabRoom = createCheckpointFolioCollabRoom(
  ownerSyntheticSessionAuthorityReader,
);

export default checkpointFolioCollabRoom;
