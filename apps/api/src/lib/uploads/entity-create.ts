/**
 * `entity_create` purpose: a presigned-upload flow that ends in a
 * new `entities` row + first `entityVersions` + first `fields`
 * record, exactly like the legacy multipart endpoint at
 * `apps/api/src/handlers/entities/upload.ts`.
 *
 * Splits into two callbacks consumed by the generic presign /
 * finalize dispatchers:
 *
 * - `validateEntityCreate`: cheap up-front checks (workspace
 *   entity-count limit, property existence + type) so the API
 *   can refuse to issue a URL the user couldn't redeem anyway.
 *
 * - `finalizeEntityCreate`: the transactional domain step.
 *   Reuses `resolveEntityCreateFileName` (filename de-duplication) and
 *   `allocateEntityStamp` (workspace doc-sequence) from the
 *   existing slice. Mirrors the original handler's audit log,
 *   workspace `lastActivityAt` bump, and post-promote PDF-derivative
 *   + extraction enqueues.
 */
import { panic, Result } from "better-result";
import type { Err, Ok } from "better-result";
import { and, eq, ne, or, sql } from "drizzle-orm";

import { FINALIZE_CLAIM_TIMEOUT_MS } from "@stll/api-contract";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type {
  PendingUploadFinalizedResult,
  PendingUploadPurposeData,
} from "@/api/db/schema";
import {
  entities,
  fields,
  pendingUploads,
  properties,
  workspaces,
} from "@/api/db/schema";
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
  lockObjectCleanupIntentsForWriter,
  retirePublishedObjectCleanupIntentsInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";
import { allocateEntityStamp } from "@/api/lib/document-counter";
import { UPLOAD_DOCUMENT_SOURCE } from "@/api/lib/document-source";
import {
  insertNamedEntity,
  resolveSiblingNameForInsert,
} from "@/api/lib/entities/sibling-name-insert";
import { lockWorkspacesForEntityCap } from "@/api/lib/entity-cap-lock";
import { insertEntityVersion } from "@/api/lib/entity-versions/insert-entity-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  enqueueImageThumbnailOrMarkFailed,
  enqueuePdfDerivativeOrMarkFailed,
} from "@/api/lib/file-derivative-queue";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import {
  detectFileEncryption,
  uploadFileEncryption,
} from "@/api/lib/files/detect-file-encryption";
import {
  allocateFileObject,
  fileContentWithMintedObject,
} from "@/api/lib/files/file-object-ids";
import { pdfDerivativeStateForFile } from "@/api/lib/files/gotenberg";
import { thumbnailDerivativeStateForFile } from "@/api/lib/files/image-derivative";
import { createFileKey } from "@/api/lib/files/utils";
import { maybeStartUploadTriggeredFlows } from "@/api/lib/flows/maybe-start-upload-triggered-flows";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import type { SanitizedFileName } from "@/api/lib/sanitize-filename";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import {
  processExtraction,
  requestNativeExtractionRun,
} from "@/api/lib/search/process-extraction";
import { flushEntitySearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import type { PromotedUploadObject } from "@/api/lib/uploads/promote-tmp-object";
import {
  finalizeErr,
  finalizeOk,
  UploadFinalizeError,
} from "@/api/lib/uploads/runtime";

type ResolveFileNameProps = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  parentId: SafeId<"entity"> | null;
  name: SanitizedFileName;
};

export const resolveEntityCreateFileName = async ({
  tx,
  workspaceId,
  parentId,
  name,
}: ResolveFileNameProps) => {
  const value = await resolveSiblingNameForInsert({
    tx,
    workspaceId,
    parentId,
    name,
    kind: "document",
  });
  return {
    renamed: String(value.name) !== name,
    value: value.fileName,
    name: value.name,
  };
};

export type ValidateEntityCreateProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  propertyId: SafeId<"property">;
  parentId: SafeId<"entity"> | null;
};

export type ValidateEntityCreateCapacityProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  propertyId?: SafeId<"property"> | null;
  parentId: SafeId<"entity"> | null;
  entityCount: number;
};

type EntityCreateReservationFilterProps = {
  workspaceId: SafeId<"workspace">;
  excludeUploadId?: SafeId<"pendingUpload"> | undefined;
};

const activeEntityCreateReservationFilter = ({
  workspaceId,
  excludeUploadId,
}: EntityCreateReservationFilterProps) => {
  const timeoutSec = Math.floor(FINALIZE_CLAIM_TIMEOUT_MS / 1000);
  const baseFilter = and(
    eq(pendingUploads.workspaceId, workspaceId),
    eq(pendingUploads.purpose, "entity_create"),
    or(
      and(
        or(
          eq(pendingUploads.status, "pending"),
          eq(pendingUploads.status, "failed"),
        ),
        sql`${pendingUploads.expiresAt} > NOW()`,
      ),
      and(
        eq(pendingUploads.status, "scanning"),
        or(
          sql`${pendingUploads.expiresAt} > NOW()`,
          sql`${pendingUploads.claimedAt} >= NOW() - ${timeoutSec} * interval '1 second'`,
        ),
      ),
    ),
  );

  if (!excludeUploadId) {
    return baseFilter;
  }

  return and(baseFilter, ne(pendingUploads.id, excludeUploadId));
};

type CountActiveEntityCreateReservationsProps = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  excludeUploadId?: SafeId<"pendingUpload"> | undefined;
};

export const countActiveEntityCreateReservations = async ({
  tx,
  workspaceId,
  excludeUploadId,
}: CountActiveEntityCreateReservationsProps): Promise<number> =>
  await tx.$count(
    pendingUploads,
    activeEntityCreateReservationFilter({ workspaceId, excludeUploadId }),
  );

export type EntityCreateWriteFailureStatus =
  | "property-not-found"
  | "property-type-mismatch"
  | "parent-not-found"
  | "parent-type-mismatch"
  | "entities-limit-reached";

export const entityCreateWriteErrorMessage = (
  status: EntityCreateWriteFailureStatus,
): string => {
  if (status === "property-not-found") {
    return "Property not found in workspace";
  }
  if (status === "property-type-mismatch") {
    return "Property isn't of type file";
  }
  if (status === "parent-not-found") {
    return "Parent entity not found in this workspace";
  }
  if (status === "entities-limit-reached") {
    return "Entities limit reached";
  }
  return "Parent entity must be a folder";
};

type CheckEntityCreateParentForInsertProps = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  parentId: SafeId<"entity"> | null;
};

export const checkEntityCreateParentForInsert = async ({
  tx,
  workspaceId,
  parentId,
}: CheckEntityCreateParentForInsertProps): Promise<
  Result<void, "parent-not-found" | "parent-type-mismatch">
> => {
  if (!parentId) {
    return Result.ok(undefined);
  }

  const parentRows = await tx
    .select({ id: entities.id, kind: entities.kind })
    .from(entities)
    .where(
      and(eq(entities.id, parentId), eq(entities.workspaceId, workspaceId)),
    )
    .limit(1)
    .for("update");
  const parent = parentRows.at(0);

  if (!parent) {
    return Result.err("parent-not-found");
  }
  if (parent.kind !== "folder") {
    return Result.err("parent-type-mismatch");
  }

  return Result.ok(undefined);
};

type CheckEntityCreateTargetForInsertProps = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  propertyId: SafeId<"property">;
  parentId: SafeId<"entity"> | null;
};

export const checkEntityCreateTargetForInsert = async ({
  tx,
  workspaceId,
  propertyId,
  parentId,
}: CheckEntityCreateTargetForInsertProps): Promise<
  Result<
    { propertyId: SafeId<"property"> },
    Exclude<EntityCreateWriteFailureStatus, "entities-limit-reached">
  >
> => {
  const propertyRows = await tx
    .select({ id: properties.id, content: properties.content })
    .from(properties)
    .where(
      and(
        eq(properties.id, propertyId),
        eq(properties.workspaceId, workspaceId),
      ),
    )
    .limit(1)
    .for("update");
  const property = propertyRows.at(0);

  if (!property) {
    return Result.err("property-not-found");
  }
  if (property.content.type !== "file") {
    return Result.err("property-type-mismatch");
  }

  const parentResult = await checkEntityCreateParentForInsert({
    tx,
    workspaceId,
    parentId,
  });
  if (Result.isError(parentResult)) {
    return Result.err(parentResult.error);
  }

  return Result.ok({ propertyId: property.id });
};

/**
 * Cheap pre-flight: entity-count capacity + optional property
 * existence/type + parent existence/type. Recursive folder uploads
 * use `entityCount` to validate the whole planned tree before any
 * folders are committed.
 *
 * @yields safeDb errors out to the parent safe-handler.
 */
type ValidateEntityCreateGenerator = AsyncGenerator<
  Err<never, SafeDbError>,
  Ok<undefined> | Err<never, HandlerError<400>>,
  unknown
>;

export const validateEntityCreateCapacity = async function* ({
  safeDb,
  workspaceId,
  propertyId,
  parentId,
  entityCount,
}: ValidateEntityCreateCapacityProps): ValidateEntityCreateGenerator {
  if (!Number.isInteger(entityCount) || entityCount < 1) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Entity create count must be a positive integer",
      }),
    );
  }

  const parentResult = parentId
    ? safeDb((tx) =>
        tx.query.entities.findFirst({
          columns: { id: true, kind: true },
          where: { id: { eq: parentId }, workspaceId: { eq: workspaceId } },
        }),
      )
    : Promise.resolve(Result.ok(null));
  const propertyResult = propertyId
    ? safeDb((tx) =>
        tx.query.properties.findFirst({
          columns: { id: true, content: true },
          where: { id: { eq: propertyId }, workspaceId: { eq: workspaceId } },
        }),
      )
    : Promise.resolve(Result.ok(null));

  const [
    existingEntityCountResult,
    reservedEntityCountResult,
    resolvedPropertyResult,
    parentResultValue,
  ] = await Promise.all([
    safeDb((tx) => tx.$count(entities, eq(entities.workspaceId, workspaceId))),
    safeDb(
      async (tx) =>
        await countActiveEntityCreateReservations({
          tx,
          workspaceId,
        }),
    ),
    propertyResult,
    parentResult,
  ]);

  const existingEntityCount = yield* existingEntityCountResult;
  const reservedEntityCount = yield* reservedEntityCountResult;
  const property = yield* resolvedPropertyResult;
  const parent = yield* parentResultValue;

  if (
    existingEntityCount + reservedEntityCount + entityCount >
    LIMITS.entitiesCount
  ) {
    return Result.err(
      new HandlerError({ status: 400, message: "Entities limit reached" }),
    );
  }
  if (propertyId && !property) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Property not found in workspace",
      }),
    );
  }
  if (property && property.content.type !== "file") {
    return Result.err(
      new HandlerError({ status: 400, message: "Property isn't of type file" }),
    );
  }
  if (parentId && !parent) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Parent entity not found in this workspace",
      }),
    );
  }
  if (parent && parent.kind !== "folder") {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Parent entity must be a folder",
      }),
    );
  }

  return Result.ok(undefined);
};

export const validateEntityCreate = async function* (
  props: ValidateEntityCreateProps,
): ValidateEntityCreateGenerator {
  return yield* validateEntityCreateCapacity({
    ...props,
    entityCount: 1,
  });
};

type CheckEntityCreateCapacityForInsertProps = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityCount: number;
  excludeUploadId?: SafeId<"pendingUpload"> | undefined;
};

export const checkEntityCreateCapacityForInsert = async ({
  tx,
  workspaceId,
  entityCount,
  excludeUploadId,
}: CheckEntityCreateCapacityForInsertProps): Promise<
  Result<void, "entities-limit-reached">
> => {
  if (!Number.isInteger(entityCount) || entityCount < 1) {
    panic("Entity create insert count must be a positive integer");
  }

  // See `lockWorkspacesForEntityCap` for the canonical lock order
  // every entity-creating path follows (issue #1139).

  await lockWorkspacesForEntityCap(tx, [workspaceId]);

  const existingEntityCount = await tx.$count(
    entities,
    eq(entities.workspaceId, workspaceId),
  );

  const reservedEntityCount = await countActiveEntityCreateReservations({
    tx,
    workspaceId,
    excludeUploadId,
  });

  if (
    existingEntityCount + reservedEntityCount + entityCount >
    LIMITS.entitiesCount
  ) {
    return Result.err("entities-limit-reached");
  }

  return Result.ok(undefined);
};

export type FinalizeEntityCreateProps = {
  safeDb: SafeDb;
  recordAuditEvent: AuditRecorder;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  declaredName: string;
  declaredMime: string;
  declaredSize: number;
  declaredSha256Hex: string;
  purposeData: EntityCreatePurposeData;
  scanWarnings: string[] | undefined;
  /** The staged upload as scanned, before reference removal. */
  scanned: ScannedFile;
  uploadId: SafeId<"pendingUpload">;
  claimRequestId: string;
  promoteTmpObject: (
    finalKey: string,
  ) => Promise<Result<PromotedUploadObject, UploadFinalizeError>>;
};

type EntityCreatePurposeData = Extract<
  PendingUploadPurposeData,
  { type: "entity_create" }
> & {
  /**
   * Optional for compatibility with pending rows created before
   * folder-aware presigned uploads. New presigns always write an
   * explicit `null` for root uploads.
   */
  parentId?: SafeId<"entity"> | null;
};

/**
 * Domain transaction for `entity_create`. Called by the generic
 * finalize runtime after scan-pass. It promotes the staged object
 * before committing DB rows that point at the final key. Returns the
 * same response shape as the legacy multipart handler so the web UI
 * doesn't need a discriminated response type.
 *
 * @yields safeDb errors out to the parent safe-handler.
 */
export const finalizeEntityCreate = async function* ({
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
  scanWarnings,
  scanned,
  uploadId,
  claimRequestId,
  promoteTmpObject,
}: FinalizeEntityCreateProps) {
  const sanitizedName = sanitizeFilename(declaredName);

  // PDF encryption check matches the legacy handler — we still
  // need to know whether to enqueue a PDF derivative or mark it
  // failed up front. The byte buffer is in memory anyway because
  // the finalize runtime had to download it for scanning.
  const encryption = uploadFileEncryption(
    await detectFileEncryption({ mimeType: declaredMime, scanned }),
    handlerErrorContext("entityCreate.detectEncryption", {
      mimeType: declaredMime,
      sizeBytes: String(declaredSize),
    }),
  );
  if (encryption === null) {
    return finalizeErr({
      status: 422,
      message: "Failed to open PDF: file appears corrupted",
      rejectReason: "pdf-open-failed",
    });
  }
  const { encrypted } = encryption;

  const fileId = allocateFileObject();
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const finalKey = createFileKey({
    organizationId,
    workspaceId,
    fileId,
    mimeType: declaredMime,
  });

  const promoteResult = await promoteTmpObject(finalKey);
  if (Result.isError(promoteResult)) {
    return promoteResult;
  }

  try {
    type WriteResult =
      | {
          status: "ok";
          finalized: Extract<
            PendingUploadFinalizedResult,
            { type: "entity_create" }
          >;
        }
      | { status: EntityCreateWriteFailureStatus };

    const parentId = purposeData.parentId ?? null;

    const writeResultResult = await safeDb(async (tx): Promise<WriteResult> => {
      const capacityResult = await checkEntityCreateCapacityForInsert({
        tx,
        workspaceId,
        entityCount: 1,
        excludeUploadId: uploadId,
      });
      if (Result.isError(capacityResult)) {
        return { status: capacityResult.error };
      }

      await lockObjectCleanupIntentsForWriter(tx, [
        promoteResult.value.intentId,
      ]);

      const targetResult = await checkEntityCreateTargetForInsert({
        tx,
        workspaceId,
        propertyId: purposeData.propertyId,
        parentId,
      });
      if (Result.isError(targetResult)) {
        return { status: targetResult.error };
      }

      const renamed = await resolveEntityCreateFileName({
        tx,
        workspaceId,
        parentId,
        name: sanitizedName,
      });

      const entityStamp = await allocateEntityStamp(tx, workspaceId);

      await insertNamedEntity(tx, {
        id: entityId,
        workspaceId,
        parentId,
        name: renamed.name,
        createdBy: userId,
        docSequence: entityStamp.docSequence,
      });
      await insertEntityVersion(tx, {
        id: entityVersionId,
        workspaceId,
        entityId,
        createdBy: userId,
        versionNumber: 1,
        source: purposeData.importSource ?? UPLOAD_DOCUMENT_SOURCE,
        stamp: entityStamp.stamp,
      });
      await tx
        .update(entities)
        .set({ currentVersionId: entityVersionId })
        .where(eq(entities.id, entityId));
      await tx.insert(fields).values({
        id: fieldId,
        workspaceId,
        propertyId: targetResult.value.propertyId,
        entityVersionId,
        content: fileContentWithMintedObject({
          type: "file",
          version: 1,
          id: fileId,
          fileName: renamed.value,
          mimeType: declaredMime,
          sizeBytes: declaredSize,
          encryption,
          sha256Hex: declaredSha256Hex,
          pdfFileId: null,
          pdfDerivative: pdfDerivativeStateForFile({
            encrypted,
            mimeType: declaredMime,
          }),
          thumbnailFileId: null,
          thumbnailDerivative: thumbnailDerivativeStateForFile({
            encrypted,
            mimeType: declaredMime,
          }),
          ...(scanWarnings !== undefined && { scanWarnings }),
        }),
      });
      await tx
        .update(workspaces)
        .set({ lastActivityAt: new Date() })
        .where(eq(workspaces.id, workspaceId));

      // Durable extraction request, committed with the file it reads. The
      // post-promote call below only accelerates the queue handoff.
      await requestNativeExtractionRun({ entityId, tx });
      await enqueueEntitySearchRepairs(tx, [entityId]);

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: entityId,
        changes: {
          created: {
            old: null,
            new: {
              kind: "document",
              fileName: renamed.value,
              mimeType: declaredMime,
              sizeBytes: declaredSize,
              propertyId: targetResult.value.propertyId,
              parentId,
            },
          },
        },
      });

      const finalized: Extract<
        PendingUploadFinalizedResult,
        { type: "entity_create" }
      > = {
        type: "entity_create",
        entityId,
        fileId,
        fileName: renamed.value,
        renamed: renamed.renamed,
      };

      // audit: skip — final FSM transition on pending_uploads;
      // the entity-level audit row landed above in this same transaction.
      const finalizedRows = await tx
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
        )
        .returning({ id: pendingUploads.id });
      if (!finalizedRows.at(0)) {
        panic("Pending upload finalize marker update returned no rows");
      }

      await retirePublishedObjectCleanupIntentsInTransaction({
        tx,
        intentIds: [promoteResult.value.intentId],
      });
      return { status: "ok", finalized };
    });
    const writeResult = yield* writeResultResult;
    if (writeResult.status !== "ok") {
      return finalizeErr({
        status: 400,
        message: entityCreateWriteErrorMessage(writeResult.status),
        rejectReason: writeResult.status,
      });
    }
    const { finalized } = writeResult;

    afterCommit(() => {
      detached(
        async () =>
          flushEntitySearchRepairs([entityId]).catch(
            createErrorCapture(handlerErrorContext("entityCreate.flushSearch")),
          ),
        "entity-create.flush-entity-search-repairs",
      );
    });

    const afterPromote = () => {
      // Async kickoffs mirror the legacy handler. They run only after
      // both promotion and the DB transaction have succeeded, so
      // consumers never read a final key before it exists.
      detached(
        async () =>
          processExtraction(entityId).catch((error: unknown) => {
            captureError(
              error,
              handlerErrorContext("entityCreate.processExtraction", {
                entityId,
                mimeType: declaredMime,
              }),
            );
          }),
        "entity-create.process-extraction",
      );
      // File-upload flow trigger. Fire-and-forget on the USER upload path only;
      // flow-created documents (create-document step) never reach this call site.
      detached(
        async () =>
          maybeStartUploadTriggeredFlows({
            entityId,
            workspaceId,
            organizationId,
            fileName: finalized.fileName,
          }).catch((error: unknown) => {
            captureError(
              error,
              handlerErrorContext("entityCreate.startFlows", {
                entityId,
                workspaceId,
              }),
            );
          }),
        "entity-create.maybe-start-upload-triggered-flows",
      );
      afterCommit(() => {
        detached(
          async () =>
            enqueuePdfDerivativeOrMarkFailed({
              encrypted,
              entityId,
              fieldId,
              mimeType: declaredMime,
              organizationId,
              userId,
              workspaceId,
            }).catch((error: unknown) => {
              captureError(
                error,
                handlerErrorContext("entityCreate.enqueuePdfDerivative", {
                  entityId,
                  fieldId,
                  mimeType: declaredMime,
                }),
              );
            }),
          "entity-create.enqueue-pdf-derivative-or-mark-failed",
        );
      });
      afterCommit(() => {
        detached(
          async () =>
            enqueueImageThumbnailOrMarkFailed({
              encrypted,
              entityId,
              fieldId,
              mimeType: declaredMime,
              organizationId,
              userId,
              workspaceId,
            }).catch((error: unknown) => {
              captureError(
                error,
                handlerErrorContext("entityCreate.enqueueThumbnail", {
                  entityId,
                  fieldId,
                  mimeType: declaredMime,
                }),
              );
            }),
          "entity-create.enqueue-image-thumbnail-or-mark-failed",
        );
      });
    };

    return finalizeOk({ finalizedResult: finalized, finalKey, afterPromote });
  } finally {
    await promoteResult.value.cleanup();
  }
};

/** Local re-export so the generic dispatcher can narrow on it. */
export { UploadFinalizeError };
