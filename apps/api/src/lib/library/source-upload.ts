import { panic, Result } from "better-result";

import {
  LIBRARY_SOURCE_EMPTY_CODE,
  LIBRARY_UNSUPPORTED_FORMAT_CODE,
} from "@stll/api-contract/library";
import {
  LIBRARY_MARKDOWN_MAX_BYTES,
  LIBRARY_MARKDOWN_MAX_SIZE_TEXT,
} from "@stll/api-contract/library-markdown";
import {
  DOCX_MIME_TYPE,
  EPUB_MIME_TYPE,
  MARKDOWN_EXTENSIONS,
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { classifyFailure } from "@stll/errors";
import { createSha256 } from "@stll/sha256/bun";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  BUFFER_INTENT_DELETE_TIMEOUT_MS,
  cleanupObjectAfterWriter,
  lockObjectCleanupIntentsForWriter,
  lockOrganizationObjectIntentsForWriter,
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
import { decodeMarkdown } from "@/api/lib/library/markdown-book";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { S3_OBJECT_WRITE_CERTAINTY } from "@/api/lib/s3";
import type { S3ObjectWriteCertainty } from "@/api/lib/s3";
import {
  headObject,
  readTenantS3ArrayBuffer,
  S3ObjectMissingError,
} from "@/api/lib/s3-presign";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";

export type LibrarySourceFormat = "docx" | "pdf" | "epub" | "markdown";

export const LIBRARY_SOURCE_UPLOAD_MIME_TYPES = [
  DOCX_MIME_TYPE,
  PDF_MIME_TYPE,
  EPUB_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
] as const;

export type LibrarySourceUploadMimeType =
  (typeof LIBRARY_SOURCE_UPLOAD_MIME_TYPES)[number];

const UPLOAD_READ_TIMEOUT_MS = 60_000;

/** Whether a file is small enough for its format, before it is uploaded. */
export const checkLibrarySourceSize = (
  format: LibrarySourceFormat,
  byteSize: number,
): Result<void, HandlerError> =>
  format === "markdown" && byteSize > LIBRARY_MARKDOWN_MAX_BYTES
    ? Result.err(
        new HandlerError({
          status: 400,
          code: LIBRARY_UNSUPPORTED_FORMAT_CODE,
          message: `The Markdown file is larger than ${LIBRARY_MARKDOWN_MAX_SIZE_TEXT}.`,
          hint: "Split the book into several files and import them together.",
        }),
      )
    : Result.ok();

export const libraryImportUploadKey = ({
  organizationId,
  uploadId,
}: {
  organizationId: SafeId<"organization">;
  uploadId: SafeId<"libraryImportUpload">;
}): string => `${organizationId}/library/import-uploads/${uploadId}`;

export const librarySourceFormatForMimeType = (
  mimeType: LibrarySourceUploadMimeType,
): LibrarySourceFormat => {
  switch (mimeType) {
    case DOCX_MIME_TYPE:
      return "docx";
    case PDF_MIME_TYPE:
      return "pdf";
    case EPUB_MIME_TYPE:
      return "epub";
    case MARKDOWN_MIME_TYPE:
      return "markdown";
    default:
      mimeType satisfies never;
      return panic("Unsupported library source MIME type");
  }
};

const DOCX_EXTENSION = ".docx";
const PDF_EXTENSION = ".pdf";
const EPUB_EXTENSION = ".epub";

const MIME_BY_FORMAT = {
  docx: DOCX_MIME_TYPE,
  pdf: PDF_MIME_TYPE,
  epub: EPUB_MIME_TYPE,
  markdown: MARKDOWN_MIME_TYPE,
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
 * Validate source format admission (DOCX, text-native PDF, EPUB and Markdown).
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
  if (
    file.type === MARKDOWN_MIME_TYPE ||
    MARKDOWN_EXTENSIONS.some((extension) => lowerName.endsWith(extension))
  ) {
    return Result.ok("markdown");
  }

  return Result.err(
    new HandlerError({
      status: 400,
      code: LIBRARY_UNSUPPORTED_FORMAT_CODE,
      message:
        "Unsupported library file format. Upload a DOCX, text-native PDF, EPUB, or Markdown file.",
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

const scanLibrarySourceBytes = async ({
  bytes,
  fileName: rawFileName,
  format,
}: {
  bytes: ArrayBuffer;
  fileName: string;
  format: LibrarySourceFormat;
}): Promise<Result<ScannedLibrarySource, HandlerError>> => {
  const sized = checkLibrarySourceSize(format, bytes.byteLength);
  if (Result.isError(sized)) {
    return sized;
  }
  const fileName = sanitizeFilenamePreservingExtension(rawFileName);
  const scanned = await scanUploadForHandler({
    bytes,
    ownership: "transfer",
    declaredMimeType: MIME_BY_FORMAT[format],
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

  // Nothing in the bytes marks Markdown, so its name alone says what it is.
  if (format === "markdown") {
    const decoded = decodeMarkdown(new Uint8Array(scanned.value.bytes));
    if (Result.isError(decoded)) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: LIBRARY_UNSUPPORTED_FORMAT_CODE,
          message: decoded.error.message,
          cause: decoded.error,
        }),
      );
    }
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

export const scanLibrarySourceFile = async (
  file: File,
): Promise<Result<ScannedLibrarySource, HandlerError>> => {
  const formatValid = validateLibrarySourceFormat(file);
  if (Result.isError(formatValid)) {
    return formatValid;
  }

  const bytes = await file.arrayBuffer();
  return await scanLibrarySourceBytes({
    bytes,
    fileName: sanitizeFilenamePreservingExtension(file.name),
    format: formatValid.value,
  });
};

export const readAndScanLibraryImportUpload = async ({
  organizationId,
  uploadId,
  fileName,
  mimeType,
}: {
  organizationId: SafeId<"organization">;
  uploadId: SafeId<"libraryImportUpload">;
  fileName: string;
  mimeType: LibrarySourceUploadMimeType;
}): Promise<Result<ScannedLibrarySource, HandlerError>> => {
  const uploadKey = libraryImportUploadKey({ organizationId, uploadId });
  const head = await headObject(uploadKey);
  if (Result.isError(head)) {
    return Result.err(
      S3ObjectMissingError.is(head.error)
        ? new HandlerError({
            status: 409,
            code: LIBRARY_SOURCE_EMPTY_CODE,
            message: "The library import upload has not arrived.",
            hint: "Reserve a new library import upload, PUT the file to its URL, and retry.",
            cause: head.error,
          })
        : classifyFailure(
            new HandlerError({
              status: 500,
              message: "Failed to read the library import upload",
              cause: head.error,
            }),
            "upstream_unavailable",
          ),
    );
  }
  if (head.value.contentLength > FILE_SIZE_LIMIT_BYTES.document) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: LIBRARY_SOURCE_EMPTY_CODE,
        message: "The library import upload is larger than its slot allows.",
      }),
    );
  }
  const safeFileName = sanitizeFilenamePreservingExtension(fileName);
  const bytesResult = await Result.tryPromise({
    try: async () =>
      await readTenantS3ArrayBuffer({
        key: uploadKey,
        scope: { organizationId, workspaceId: null },
        signal: AbortSignal.timeout(UPLOAD_READ_TIMEOUT_MS),
      }),
    catch: (cause) =>
      classifyFailure(
        new HandlerError({
          status: 500,
          message: "Failed to read the library import upload",
          cause,
        }),
        "upstream_unavailable",
      ),
  });
  if (Result.isError(bytesResult)) {
    return Result.err(bytesResult.error);
  }
  return await scanLibrarySourceBytes({
    bytes: bytesResult.value,
    fileName: safeFileName,
    format: librarySourceFormatForMimeType(mimeType),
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

// Publication and removal acquire the organization fence before any row locks.
// Uploads and parsing happen outside this short commit transaction.
export const lockLibrarySourcePublication = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  intentIds: SafeId<"pendingUpload">[],
) => {
  await lockOrganizationObjectIntentsForWriter(tx, organizationId);
  await lockObjectCleanupIntentsForWriter(tx, intentIds);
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
