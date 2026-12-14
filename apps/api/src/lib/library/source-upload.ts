import { panic, Result } from "better-result";

import {
  LIBRARY_SOURCE_EMPTY_CODE,
  LIBRARY_UNSUPPORTED_FORMAT_CODE,
} from "@stll/api-contract/library";
import {
  DOCX_MIME_TYPE,
  EPUB_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { createSha256 } from "@stll/sha256/bun";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  BUFFER_INTENT_DELETE_TIMEOUT_MS,
  cleanupObjectAfterWriter,
  reserveObjectCleanupIntentsForKey,
} from "@/api/lib/buffer-intent-reconciliation";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createLibrarySourceKey, type FileKey } from "@/api/lib/file-key";
import { scanUploadForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { writeScannedObject } from "@/api/lib/file-scan/stored-object";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";
import type { CheckedFileWrite } from "@/api/lib/files/organization-file-usage";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { S3_OBJECT_WRITE_CERTAINTY } from "@/api/lib/s3";
import type { S3ObjectWriteCertainty } from "@/api/lib/s3";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";

export type LibrarySourceFormat = "docx" | "pdf" | "epub";

const DOCX_EXTENSION = ".docx";
const PDF_EXTENSION = ".pdf";
const EPUB_EXTENSION = ".epub";

const MIME_BY_FORMAT = {
  docx: DOCX_MIME_TYPE,
  pdf: PDF_MIME_TYPE,
  epub: EPUB_MIME_TYPE,
} as const satisfies Record<LibrarySourceFormat, string>;

const LIBRARY_CLEANUP_FAILURE = failureSink({
  event: "library.edition_object_cleanup_failed",
  expected: [],
});

const buildLibraryEditionObjectKey = ({
  organizationId,
  editionId,
  fileName,
}: {
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  fileName: string;
}): FileKey =>
  createLibrarySourceKey({
    organizationId,
    editionId,
    sanitizedFileName: sanitizeFilenamePreservingExtension(fileName),
  });

/**
 * Validate source format admission (DOCX, text-native PDF, and EPUB).
 */
export const validateLibrarySourceFormat = (
  file: File,
): Result<LibrarySourceFormat, HandlerError> => {
  const lowerName = file.name.toLowerCase();
  if (file.type === DOCX_MIME_TYPE || lowerName.endsWith(DOCX_EXTENSION)) {
    return Result.ok("docx");
  }
  if (file.type === PDF_MIME_TYPE || lowerName.endsWith(PDF_EXTENSION)) {
    return Result.ok("pdf");
  }
  if (file.type === EPUB_MIME_TYPE || lowerName.endsWith(EPUB_EXTENSION)) {
    return Result.ok("epub");
  }

  return Result.err(
    new HandlerError({
      status: 400,
      code: LIBRARY_UNSUPPORTED_FORMAT_CODE,
      message:
        "Unsupported library file format. Upload a DOCX, text-native PDF, or EPUB file.",
    }),
  );
};

export type ScannedLibrarySource = {
  file: ScannedFile;
  fileName: string;
  sha256Hex: string;
  byteSize: number;
  mimeType: string;
};

export const scanLibrarySourceFile = async (
  file: File,
): Promise<Result<ScannedLibrarySource, HandlerError>> => {
  const formatValid = validateLibrarySourceFormat(file);
  if (Result.isError(formatValid)) {
    return formatValid;
  }

  const fileName = sanitizeFilenamePreservingExtension(file.name);
  const bytes = await file.arrayBuffer();
  const scanned = await scanUploadForHandler({
    bytes,
    declaredMimeType: MIME_BY_FORMAT[formatValid.value],
    fileName,
  });
  if (Result.isError(scanned)) {
    return scanned;
  }

  if (scanned.value.bytes.byteLength === 0) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: LIBRARY_SOURCE_EMPTY_CODE,
        message: "Uploaded library source file must not be empty.",
      }),
    );
  }

  const sha256Hex = createSha256()
    .update(new Uint8Array(scanned.value.bytes))
    .digest("hex");

  return Result.ok({
    file: scanned.value,
    fileName,
    sha256Hex,
    byteSize: scanned.value.bytes.byteLength,
    mimeType: scanned.value.mimeType,
  });
};

export type PreparedLibrarySourceWrite = {
  objectKey: FileKey;
  intentIds: SafeId<"pendingUpload">[];
  scanState: "scanned";
  writeState: S3ObjectWriteCertainty;
};

export const storeLibraryEditionSource = async ({
  safeDb,
  organizationId,
  editionId,
  source,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  source: ScannedLibrarySource;
}): Promise<Result<PreparedLibrarySourceWrite, HandlerError | SafeDbError>> => {
  const objectKey = buildLibraryEditionObjectKey({
    organizationId,
    editionId,
    fileName: source.fileName,
  });

  const reserved = await reserveObjectCleanupIntentsForKey({
    safeDb,
    organizationId,
    objectKey,
    workspaceIds: [],
  });
  if (Result.isError(reserved)) {
    return reserved;
  }

  const intentIds = reserved.value;
  const intentId =
    intentIds.at(0) ?? panic("Library edition cleanup intent was not reserved");

  let writeState: S3ObjectWriteCertainty = S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN;
  const writeObject = async ({
    content,
    objectKey: key,
  }: CheckedFileWrite<ScannedFile>) => {
    const written = await writeScannedObject(
      { file: content, key },
      { type: "cleanup-intent", intent: intentId },
    );
    writeState = written.certainty;
    return written;
  };

  const written = await writeOrganizationFile({
    organizationId,
    objectKey,
    sizeBytes: source.byteSize,
    content: source.file,
    write: writeObject,
  });
  if (Result.isError(written)) {
    await cleanupLibrarySourceObject({
      safeDb,
      organizationId,
      objectKey,
      intentIds,
      writeState,
    });
    return written;
  }

  return Result.ok({
    objectKey,
    intentIds,
    scanState: written.value.object.scanState,
    writeState,
  });
};

export const cleanupLibrarySourceObject = async ({
  safeDb,
  organizationId,
  objectKey,
  intentIds,
  writeState,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  objectKey: string;
  intentIds: SafeId<"pendingUpload">[];
  writeState: S3ObjectWriteCertainty;
}): Promise<void> => {
  // db-await-in-loop: bounded to one or two pending-upload intents for a single S3 object key
  await Promise.all(
    intentIds.map(async (intentId) => {
      const cleaned = await cleanupObjectAfterWriter({
        safeDb,
        intentId,
        writeState,
        deleteObject: async () => {
          const deleted = await deleteOrganizationFileWithSignal(
            objectKey,
            AbortSignal.timeout(BUFFER_INTENT_DELETE_TIMEOUT_MS),
          );
          if (Result.isError(deleted)) {
            observeFailure(deleted.error, {
              sink: LIBRARY_CLEANUP_FAILURE,
              ctx: { organizationId },
            });
          }
          return Result.isOk(deleted);
        },
      });

      if (Result.isError(cleaned)) {
        observeFailure(cleaned.error, {
          sink: LIBRARY_CLEANUP_FAILURE,
          ctx: { organizationId },
        });
      }
    }),
  );
};
