/**
 * Read half of the entity-version file round-trip: resolve the file an
 * entity's CURRENT version holds in a given field, and read its bytes. The
 * write-back half is `createEntityVersionFromBuffer` in the sibling module.
 *
 * Two layers so a caller that only needs the file's identity (to pin a run
 * against it, or to refuse an unsupported type) does not pay for the object
 * read: `resolveEntityVersionFile` answers from the database alone, and
 * `readEntityVersionFile` fetches the bytes for a resolved file.
 *
 * The resolver and combined loader read the entity's live `currentVersionId`.
 * `readEntityVersionFile` may also read a separately authorized historical
 * version descriptor; callers own that authorization and identity check.
 *
 * The file field is selected by a server-validated field id rather than by
 * "the first DOCX": an entity can hold several file properties, and picking
 * one by type could act on a different file than the one the user has open.
 */

import { Result } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import type { ContentReadDb } from "@/api/lib/root-scoped-db";
import { brandPersistedUserFileId } from "@/api/lib/safe-id-boundaries";

type ResolveEntityVersionFileOptions = {
  safeDb: ContentReadDb;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  fileFieldId: SafeId<"field">;
  /** Pin a proposal to the version the caller saw before resolving its field. */
  expectedCurrentVersionId?: SafeId<"entityVersion">;
  /** The version holding the field, when it need not be the current one. */
  entityVersionId?: SafeId<"entityVersion"> | undefined;
  /**
   * Read-only entities are rejected by default because callers write a new
   * version back. A caller that only reads the bytes (to derive a separate
   * document) opts in here.
   */
  allowReadOnly?: boolean | undefined;
  /** When set, a file of any other type is rejected as not editable. */
  expectMimeType?: string | undefined;
};

export type EntityVersionFile = {
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
  entityVersionId: SafeId<"entityVersion">;
  fileId: SafeId<"userFile">;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  /** The property id of the file field, for `cloneFieldsForRevision`. */
  filePropertyId: SafeId<"property">;
};

export const resolveEntityVersionFile = async ({
  safeDb,
  workspaceId,
  entityId,
  fileFieldId,
  expectedCurrentVersionId,
  entityVersionId,
  allowReadOnly = false,
  expectMimeType,
}: ResolveEntityVersionFileOptions): Promise<
  Result<EntityVersionFile, HandlerError>
> => {
  const entity = await safeDb((tx) =>
    tx.query.entities.findFirst({
      where: { id: { eq: entityId }, workspaceId: { eq: workspaceId } },
      columns: { currentVersionId: true, readOnly: true },
    }),
  );
  if (Result.isError(entity)) {
    return Result.err(
      new HandlerError({
        status: 500,
        message: "Failed to look up the document",
        cause: entity.error,
      }),
    );
  }
  if (!entity.value?.currentVersionId) {
    return Result.err(
      new HandlerError({ status: 404, message: "Document not found" }),
    );
  }
  if (entity.value.readOnly && !allowReadOnly) {
    return Result.err(
      new HandlerError({ status: 409, message: "Document is read-only" }),
    );
  }

  const currentVersionId = entity.value.currentVersionId;

  // A new version gets new field ids. Looking up the old id first would
  // report an uneditable file instead of the version conflict.
  if (
    expectedCurrentVersionId !== undefined &&
    currentVersionId !== expectedCurrentVersionId
  ) {
    return Result.err(
      new HandlerError({
        code: "current_version_changed",
        status: 409,
        message:
          "The document changed after these edits were proposed. Read the current version and propose the edits again.",
      }),
    );
  }

  const versionId = entityVersionId ?? currentVersionId;
  const version = await safeDb((tx) =>
    tx.query.entityVersions.findFirst({
      where: {
        id: { eq: versionId },
        entityId: { eq: entityId },
        workspaceId: { eq: workspaceId },
        deletedAt: { isNull: true },
      },
      columns: { id: true },
      with: {
        // SAFETY: one version's fields, bounded by LIMITS.propertiesCount via
        // the unique (propertyId, entityVersionId) index.
        fields: {
          columns: { content: true, id: true, propertyId: true },
          orderBy: { id: "asc" },
          limit: LIMITS.propertiesCount,
        },
      },
    }),
  );
  if (Result.isError(version)) {
    return Result.err(
      new HandlerError({
        status: 500,
        message: "Failed to look up the document version",
        cause: version.error,
      }),
    );
  }
  if (!version.value) {
    return Result.err(
      new HandlerError({
        status: 404,
        message:
          entityVersionId === undefined
            ? "Current document version not found"
            : "The document version no longer exists",
      }),
    );
  }

  const fileField = version.value.fields.find(
    (field) => field.id === fileFieldId,
  );
  if (
    !fileField ||
    fileField.content.type !== "file" ||
    fileField.content.encrypted ||
    (expectMimeType !== undefined &&
      fileField.content.mimeType !== expectMimeType)
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message:
          expectMimeType === DOCX_MIME_TYPE
            ? "The active file field is not an editable DOCX file"
            : "The active file field is not a readable file",
      }),
    );
  }
  const fileContent = fileField.content;

  return Result.ok({
    entityId,
    workspaceId,
    entityVersionId: versionId,
    fileId: brandPersistedUserFileId(fileContent.id),
    fileName: fileContent.fileName,
    mimeType: fileContent.mimeType,
    sizeBytes: fileContent.sizeBytes,
    filePropertyId: fileField.propertyId,
  });
};

export const readEntityVersionFile = async (
  file: EntityVersionFile,
  organizationId: SafeId<"organization">,
  signal?: AbortSignal,
): Promise<Result<ScannedFile, HandlerError>> => {
  if (file.sizeBytes > FILE_SIZE_LIMIT_BYTES.document) {
    return Result.err(
      new HandlerError({
        code: "document_too_large",
        status: 413,
        message: `Document exceeds the ${FILE_SIZE_LIMIT_BYTES.document}-byte size limit`,
      }),
    );
  }

  return await Result.tryPromise({
    try: async () =>
      await readStoredFile({
        key: createFileKey({
          organizationId,
          workspaceId: file.workspaceId,
          fileId: file.fileId,
          mimeType: file.mimeType,
        }),
        mimeType: file.mimeType,
        ...(signal === undefined ? {} : { signal }),
      }),
    catch: (cause) =>
      new HandlerError({
        status: 500,
        message: "Failed to read the document content",
        cause,
      }),
  });
};

type LoadEntityVersionFileBufferOptions = ResolveEntityVersionFileOptions & {
  organizationId: SafeId<"organization">;
  signal?: AbortSignal;
};

export type EntityVersionFileBuffer = EntityVersionFile & {
  buffer: ArrayBuffer;
  /** The same bytes as a parser input; the file key proves they were scanned. */
  scanned: ScannedFile;
};

export const loadEntityVersionFileBuffer = async ({
  organizationId,
  signal,
  ...options
}: LoadEntityVersionFileBufferOptions): Promise<
  Result<EntityVersionFileBuffer, HandlerError>
> => {
  const file = await resolveEntityVersionFile(options);
  if (Result.isError(file)) {
    return file;
  }
  const scanned = await readEntityVersionFile(
    file.value,
    organizationId,
    signal,
  );
  if (Result.isError(scanned)) {
    return scanned;
  }
  return Result.ok({
    ...file.value,
    buffer: scanned.value.bytes,
    scanned: scanned.value,
  });
};

type LoadEntityVersionDocxBufferOptions = Omit<
  LoadEntityVersionFileBufferOptions,
  "expectMimeType"
>;

/**
 * The DOCX case: the undecoded bytes folio parses and re-serialises. A
 * caller that hands the buffer to folio needs this guarantee, not just a
 * file.
 */
export const loadEntityVersionDocxBuffer = async (
  options: LoadEntityVersionDocxBufferOptions,
): Promise<Result<EntityVersionFileBuffer, HandlerError>> =>
  await loadEntityVersionFileBuffer({
    ...options,
    expectMimeType: DOCX_MIME_TYPE,
  });
