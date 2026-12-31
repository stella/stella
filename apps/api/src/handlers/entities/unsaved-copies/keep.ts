import { panic, Result, UnhandledException } from "better-result";
import * as v from "valibot";

import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { UNSAVED_COPY_FORMATS, UNSAVED_COPY_MIME_TYPES } from "@/api/db/schema";
import type { UnsavedCopyFormat } from "@/api/db/schema";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  cleanupObjectAfterWriter,
  isBufferIntentWorkspaceUnavailableError,
  reserveObjectCleanupIntent,
} from "@/api/lib/buffer-intent-reconciliation";
import {
  fileSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import {
  KEEP_COPY_OUTCOME,
  keepUnsavedCopy,
} from "@/api/lib/entities/unsaved-document-copies";
import { validateDesktopEditFileBuffer } from "@/api/lib/entity-versions/validate-desktop-edit-file-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanUpload } from "@/api/lib/file-scan/scan-upload";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import {
  organizationFileUsageHandlerError,
  writeOrganizationFile,
} from "@/api/lib/files/organization-file-usage";
import { unsavedCopyObjectKey } from "@/api/lib/files/unsaved-copy-object-key";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import {
  S3_OBJECT_WRITE_CERTAINTY,
  writeS3ObjectWithRetry,
} from "@/api/lib/s3";
import type { S3ObjectWriteCertainty } from "@/api/lib/s3";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";

import { unsavedCopyRevisionFieldSchema } from "./schema";

const DELETE_TIMEOUT_MS = 10_000;

const config = {
  effect: "write",
  aggregateMutation: { type: "aggregate", aggregates: ["entity"] },
  // Not a replacement of what somebody read: the one editor that owns the copy
  // counts its states, and a state never takes the place of a later one.
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: noResourceSetUpdates("Only its author sees an unsaved copy"),
  contentDelivery: {
    type: "none",
    reason: "Stores the caller's text and returns no stored bytes.",
  },
  description:
    "Keep the caller's text beside a document that could not be written. The document and its versions are unchanged.",
  permissions: { entity: ["update"] },
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({
    entityId: resourceIdSchema("entity"),
    copyId: resourceIdSchema("unsavedDocumentCopy"),
  }),
  body: v.strictObject({
    file: fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument }),
    sessionId: resourceIdSchema("desktopEditSession"),
    propertyId: resourceIdSchema("property"),
    format: v.picklist(UNSAVED_COPY_FORMATS),
    revision: unsavedCopyRevisionFieldSchema,
  }),
} satisfies WorkspaceHandlerConfig;

const isJsonObject = (buffer: ArrayBuffer): boolean =>
  Result.try((): unknown =>
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)),
  ).match({
    ok: (value) =>
      typeof value === "object" && value !== null && !Array.isArray(value),
    err: () => false,
  });

type InspectCopyOptions = {
  buffer: ArrayBuffer;
  fileName: string;
  format: UnsavedCopyFormat;
};

/** Only bytes that are what they claim, and pass the scan, are stored. */
const inspectCopy = async ({
  buffer,
  fileName,
  format,
}: InspectCopyOptions): Promise<Result<void, HandlerError>> => {
  const isReadable =
    format === "docx"
      ? (await validateDesktopEditFileBuffer({ buffer, fileType: "docx" }))
          .valid
      : isJsonObject(buffer);
  if (!isReadable) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: "unsaved_copy_invalid",
        message: "The copy is not a readable document",
      }),
    );
  }
  const scanned = await scanUpload({
    bytes: buffer,
    declaredMimeType: UNSAVED_COPY_MIME_TYPES[format],
    fileName,
  });
  return Result.isError(scanned)
    ? Result.err(
        new HandlerError({
          status: 422,
          code: "unsaved_copy_invalid",
          message: "The copy did not pass the file scan",
          cause: scanned.error,
        }),
      )
    : Result.ok(undefined);
};

type CopyObject = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  key: string;
  intentId: SafeId<"pendingUpload">;
};

const cleanupFailure = failureSink({
  event: "unsaved_copy.cleanup_failed",
  expected: [],
});

/** Deletes an object no row took over; one that a row names stays. */
const discardCopyObject = async (
  { safeDb, key, intentId, organizationId }: CopyObject,
  writeState: S3ObjectWriteCertainty,
): Promise<void> => {
  const report = (error: unknown) => {
    observeFailure(error, { sink: cleanupFailure, ctx: { organizationId } });
  };
  const settled = await cleanupObjectAfterWriter({
    deleteObject: async () => {
      const deleted = Result.flatten(
        await Result.tryPromise({
          try: async () =>
            await deleteOrganizationFileWithSignal(
              key,
              AbortSignal.timeout(DELETE_TIMEOUT_MS),
            ),
          catch: (cause) => cause,
        }),
      );
      if (Result.isError(deleted)) {
        report(deleted.error);
      }
      return Result.isOk(deleted);
    },
    intentId,
    safeDb,
    writeState,
  });
  if (Result.isError(settled)) {
    report(settled.error);
  }
};

type WriteCopyOptions = CopyObject & {
  bytes: Uint8Array;
  contentType: string;
  sha256Hex: string;
};

const writeCopyObject = async ({
  organizationId,
  key,
  intentId,
  bytes,
  contentType,
  sha256Hex,
}: WriteCopyOptions): Promise<
  Result<S3ObjectWriteCertainty, HandlerError | UnhandledException>
> => {
  const ownership = { type: "cleanup-intent", intent: intentId } as const;
  if (!isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")) {
    return await Result.tryPromise({
      try: async () =>
        await writeS3ObjectWithRetry(
          { contentType, data: bytes, key },
          ownership,
        ),
      catch: (cause) => new UnhandledException({ cause }),
    });
  }
  return Result.mapError(
    await writeOrganizationFile({
      // A full plan must not cost the person their text.
      capacity: "recorded",
      organizationId,
      objectKey: key,
      sizeBytes: bytes.byteLength,
      contentSha256Hex: sha256Hex,
      content: bytes,
      write: async ({ content, objectKey }) =>
        await writeS3ObjectWithRetry(
          { contentType, data: content, key: objectKey },
          ownership,
        ),
    }),
    organizationFileUsageHandlerError,
  );
};

/**
 * The matter can close before the upload or during it. Either way the answer
 * is a clear no, and the editor offers the text as a download.
 */
const refusalOfClosedMatter = (error: SafeDbError) =>
  isBufferIntentWorkspaceUnavailableError(error)
    ? new HandlerError({
        status: 409,
        code: "workspace_not_active",
        message: "Workspace is not active",
      })
    : error;

const keepUnsavedCopyHandler = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    params: { copyId, entityId },
    body: { file, format, revision, propertyId, sessionId },
    memberRole,
    user,
    session,
    recordAuditEvent,
  }) {
    const organizationId = session.activeOrganizationId;
    const fileName = sanitizeFilename(file.name);
    const buffer = await file.arrayBuffer();
    yield* await inspectCopy({ buffer, fileName, format });

    const bytes = new Uint8Array(buffer);
    const sha256Hex = hashSha256Hex(bytes);
    const fileId = createSafeId<"userFile">();
    const key = unsavedCopyObjectKey({
      organizationId,
      workspaceId,
      fileId,
      format,
    });
    const reserved = await reserveObjectCleanupIntent({
      objectKey: key,
      organizationId,
      safeDb,
      workspaceId,
    });
    const intentId = yield* reserved.mapError(refusalOfClosedMatter);
    const object = { safeDb, organizationId, key, intentId };
    const written = await writeCopyObject({
      ...object,
      bytes,
      contentType: UNSAVED_COPY_MIME_TYPES[format],
      sha256Hex,
    });
    if (Result.isError(written)) {
      await discardCopyObject(object, S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN);
      return Result.err(written.error);
    }

    const stored = await safeDb(
      async (tx) =>
        await keepUnsavedCopy(tx, {
          authority: memberRole,
          recordAuditEvent,
          organizationId,
          workspaceId,
          entityId,
          copyId,
          userId: user.id,
          cleanupIntentId: intentId,
          copy: {
            fileName,
            sessionId,
            propertyId,
            revision,
            format,
            fileId,
            sizeBytes: bytes.byteLength,
            sha256Hex,
          },
        }),
    );
    if (Result.isError(stored)) {
      await discardCopyObject(object, written.value);
      return Result.err(refusalOfClosedMatter(stored.error));
    }
    if (stored.value !== KEEP_COPY_OUTCOME.kept) {
      await discardCopyObject(object, written.value);
    }
    switch (stored.value) {
      case KEEP_COPY_OUTCOME.kept:
      case KEEP_COPY_OUTCOME.alreadyKept:
        return Result.ok({ ok: true as const });
      case KEEP_COPY_OUTCOME.unavailable:
        return Result.err(
          new HandlerError({
            status: 404,
            code: "entity_not_found",
            message: "Document not found",
          }),
        );
      case KEEP_COPY_OUTCOME.foreign:
        return Result.err(
          new HandlerError({
            status: 409,
            code: "unsaved_copy_id_in_use",
            message: "The copy id is already in use",
          }),
        );
      case KEEP_COPY_OUTCOME.tooMany:
        return Result.err(
          new HandlerError({
            status: 409,
            code: "unsaved_copy_limit_reached",
            message: "Too many unsaved copies of this document",
            hint: "Decide about the earlier copies first.",
          }),
        );
      default:
        stored.value satisfies never;
        return panic("Unhandled unsaved copy outcome");
    }
  },
);

export default keepUnsavedCopyHandler;
