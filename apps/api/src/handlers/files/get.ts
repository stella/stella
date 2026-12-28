import { Result } from "better-result";

import {
  DOCUMENT_PROPERTIES_MAX_BYTES,
  PREVIEW_UNAVAILABLE_ERROR_CODE,
} from "@stll/api-contract";
import type { FilePart } from "@stll/api-contract/file-parts";
import {
  PDF_MIME_TYPE,
  resolveEmailMimeType,
} from "@stll/api-contract/mime-types";
import { classifyFailure } from "@stll/errors";
import { fetchWithTimeout } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { env } from "@/api/env";
import { status } from "@/api/http/status";
import { captureError } from "@/api/lib/analytics/capture";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { CONTENT_DELIVERY_AUDIT_ACTION } from "@/api/lib/audited-download";
import type { SafeId } from "@/api/lib/branded-types";
import { DocxArchiveError } from "@/api/lib/docx-archive";
import {
  DocxStampError,
  injectStamp,
  isStampableDocx,
} from "@/api/lib/docx-stamp";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { scrubDocumentProperties } from "@/api/lib/files/document-properties";
import { emailToPreview } from "@/api/lib/files/email-to-html";
import { canConvertToPdf, convertToPdf } from "@/api/lib/files/gotenberg";
import {
  fileFieldQuery,
  LIVE_VERSION_DELIVERY,
  recordLiveVersionDelivery,
} from "@/api/lib/files/live-version-field";
import {
  attachmentsWithin,
  readEmailPart,
} from "@/api/lib/files/read-email-part";
import { FILE_READ_URL_EXPIRY_SECONDS } from "@/api/lib/files/read-file";
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { observedStatus } from "@/api/lib/observability/server-error-answer";
import { getS3 } from "@/api/lib/s3";
import type { SanitizedFileName } from "@/api/lib/sanitize-filename";
import {
  fileNameWithExtension,
  sanitizeFilename,
} from "@/api/lib/sanitize-filename";
import {
  parseContentLengthHeader,
  secureDocumentResponse,
} from "@/api/lib/secure-document-response";

const STAMPED_DOWNLOAD_READ_TIMEOUT_MS = 30_000;

type ReadEmailHtmlPreviewHandlerProps = {
  scopedDb: ScopedDb;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
};

/**
 * The preview of an email that is a part of a stored file (a mailbox's
 * message, an email in an archive): read through the part link's reader,
 * which checks access and liveness, scans the part and records its delivery
 * with the part; its attachments open through the same link, under the part.
 */
export const readEmailPartHtmlPreview = async ({
  scopedDb,
  fieldId,
  organizationId,
  workspaceId,
  recordAuditEvent,
  part,
}: ReadEmailHtmlPreviewHandlerProps & { part: FilePart }) => {
  const [row] = await fileFieldQuery(scopedDb, fieldId, workspaceId);
  if (row?.content.type !== "file") {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "File not found",
      }),
    );
  }
  const read = await readEmailPart({
    scopedDb,
    fieldId,
    organizationId,
    workspaceId,
    recordAuditEvent,
    part,
  });
  if (read.isErr()) {
    return Result.err(read.error);
  }
  const preview = await emailToPreview(read.value.buffer, read.value.mimeType);
  if (preview.isErr()) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: PREVIEW_UNAVAILABLE_ERROR_CODE,
        message: "The email could not be read",
      }),
    );
  }
  const { content } = row;
  return Result.ok({
    ...preview.value,
    attachments: attachmentsWithin(preview.value.attachments, part),
    source: {
      entityId: row.entityId,
      entityName: row.entityName,
      fieldId,
      fileName: content.fileName,
      mimeType: content.mimeType,
      pdfFileId: content.pdfFileId,
      propertyId: row.propertyId,
    },
  });
};

export const readEmailHtmlPreviewHandler = async ({
  scopedDb,
  fieldId,
  organizationId,
  workspaceId,
  recordAuditEvent,
}: ReadEmailHtmlPreviewHandlerProps) => {
  const rows = await fileFieldQuery(scopedDb, fieldId, workspaceId);
  const row = rows.at(0);

  if (!row) {
    return status(404);
  }

  if (row.content.type !== "file") {
    return status(400);
  }

  const content = row.content;
  const emailMimeType = resolveEmailMimeType({
    fileName: content.fileName,
    mimeType: content.mimeType,
  });
  if (content.encrypted || !emailMimeType) {
    return status(400);
  }

  const fileKey = createFileKey({
    organizationId,
    workspaceId,
    fileId: content.id,
    mimeType: content.mimeType,
  });
  const fileBuffer = (
    await readStoredFile({ key: fileKey, mimeType: content.mimeType })
  ).bytes;
  const previewResult = await emailToPreview(fileBuffer, emailMimeType);

  if (Result.isError(previewResult)) {
    captureError(
      previewResult.error,
      handlerErrorContext(
        "files.readEmailHtmlPreviewHandler.previewResult_error",
        {
          fieldId,
          mimeType: emailMimeType,
          workspaceId,
        },
      ),
    );
    return status(422, { message: "Failed to render email preview" });
  }

  // The preview carries the message body; record the view once there is a
  // preview to return, and only while the version is still live.
  const delivery = await recordLiveVersionDelivery({
    scopedDb,
    fieldId,
    workspaceId,
    record: async (tx) =>
      await recordAuditEvent(tx, {
        action: CONTENT_DELIVERY_AUDIT_ACTION.inline,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: row.entityId,
        workspaceId,
        metadata: {
          disposition: "inline",
          fieldId,
          format: "email-html",
          mimeType: content.mimeType,
          sizeBytes: content.sizeBytes,
        },
      }),
  });
  if (delivery === LIVE_VERSION_DELIVERY.withdrawn) {
    return status(404);
  }

  return {
    ...previewResult.value,
    source: {
      entityId: row.entityId,
      entityName: row.entityName,
      fieldId,
      fileName: content.fileName,
      mimeType: content.mimeType,
      pdfFileId: content.pdfFileId,
      propertyId: row.propertyId,
    },
  };
};

// ── Stamped download (separate endpoint) ────────────────

const stampedDownloadUnreadable = failureSink({
  event: "files.stamped_download_unreadable",
  expected: [],
});

type StampedDownloadHandlerProps = {
  scopedDb: ScopedDb;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
  metadata: StampedDownloadMetadata;
};

export const STAMPED_DOWNLOAD_METADATA = ["keep", "strip"] as const;
type StampedDownloadMetadata = (typeof STAMPED_DOWNLOAD_METADATA)[number];

type PrintPdfHandlerProps = {
  scopedDb: ScopedDb;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
};

const pdfFileName = (fileName: string): SanitizedFileName => {
  const dotIndex = fileName.lastIndexOf(".");
  return fileNameWithExtension({
    name: dotIndex <= 0 ? fileName : fileName.slice(0, dotIndex),
    extension: ".pdf",
  });
};

const STORED_FILE_UNREADABLE = failureSink({
  event: "files.stored_file_unreadable",
  expected: [],
});

const PDF_CONVERSION_FAILED = failureSink({
  event: "files.pdf_conversion_failed",
  expected: [],
});

/** The store answered, but not with the file. */
const storedFileUnavailable = (storeStatus: number) =>
  new HandlerError({
    status: 502,
    code: "upstream_unavailable",
    message: `File storage answered ${String(storeStatus)}`,
  });

/** The 502 a download answers when the stored file cannot be read. */
const storedFileUnreadable = (cause: unknown) =>
  observedStatus({ sink: STORED_FILE_UNREADABLE, cause }, 502, "Bad Gateway");

/** A stored file's response, or the rejection or store answer that kept it. */
const fetchStoredFileResponse = async (
  key: string,
): Promise<Result<Response, unknown>> => {
  const response = await Result.tryPromise(
    async () =>
      await fetchWithTimeout(
        getS3().presign(key, { expiresIn: FILE_READ_URL_EXPIRY_SECONDS }),
        { timeoutMs: 30_000 },
      ),
  );
  if (Result.isError(response)) {
    return Result.err(response.error);
  }
  return response.value.ok
    ? Result.ok(response.value)
    : Result.err(storedFileUnavailable(response.value.status));
};

const pdfResponse = (buffer: ArrayBuffer, fileName: SanitizedFileName) =>
  secureDocumentResponse({
    body: buffer,
    contentLength: buffer.byteLength,
    contentType: PDF_MIME_TYPE,
    disposition: "inline",
    fileName,
  });

const streamedPdfResponse = (
  response: Response,
  fileName: SanitizedFileName,
) => {
  const contentLength = parseContentLengthHeader(
    response.headers.get("Content-Length"),
  );
  return secureDocumentResponse({
    body: response.body,
    ...(contentLength === undefined ? {} : { contentLength }),
    contentType: PDF_MIME_TYPE,
    disposition: "inline",
    fileName,
  });
};

export const printPdfHandler = async ({
  scopedDb,
  fieldId,
  organizationId,
  workspaceId,
  recordAuditEvent,
}: PrintPdfHandlerProps) => {
  const rows = await fileFieldQuery(scopedDb, fieldId, workspaceId);
  const row = rows.at(0);

  if (!row) {
    return status(404);
  }

  if (row.content.type !== "file") {
    return status(400);
  }

  const content = row.content;
  const outputName = pdfFileName(content.fileName);

  if (content.encrypted) {
    return status(400);
  }

  // Record the DOWNLOAD access only once the response bytes are in hand: this
  // endpoint streams full content, so it needs the same audit row the
  // presigned-download path emits (GDPR Art. 30 / SOC 2 access record), but a
  // failed S3 fetch or conversion must not leave a spurious download record.
  // The record re-checks the version, so a withdrawal during the read answers
  // 404.
  const recordDownload = async () =>
    await recordLiveVersionDelivery({
      scopedDb,
      fieldId,
      workspaceId,
      record: async (tx) =>
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DOWNLOAD,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: row.entityId,
          metadata: { format: "pdf" },
        }),
    });

  if (content.mimeType === PDF_MIME_TYPE || content.pdfFileId) {
    const fileKey = createFileKey({
      organizationId,
      workspaceId,
      fileId: content.pdfFileId ?? content.id,
      mimeType: PDF_MIME_TYPE,
    });
    const response = await fetchStoredFileResponse(fileKey);

    if (Result.isError(response)) {
      return storedFileUnreadable(response.error);
    }

    if ((await recordDownload()) === LIVE_VERSION_DELIVERY.withdrawn) {
      await response.value.body?.cancel();
      return status(404);
    }
    return streamedPdfResponse(response.value, outputName);
  }

  if (!canConvertToPdf(content.mimeType)) {
    return status(400);
  }

  const sourceKey = createFileKey({
    organizationId,
    workspaceId,
    fileId: content.id,
    mimeType: content.mimeType,
  });
  const source = await Result.tryPromise(
    async () =>
      await readStoredFile({
        key: sourceKey,
        mimeType: content.mimeType,
        fileName: content.fileName,
      }),
  );

  if (Result.isError(source)) {
    return storedFileUnreadable(source.error);
  }

  const conversionResult = await convertToPdf(source.value);

  if (Result.isError(conversionResult)) {
    return observedStatus(
      {
        sink: PDF_CONVERSION_FAILED,
        cause: conversionResult.error,
        ctx: { workspaceId },
      },
      502,
      "Bad Gateway",
    );
  }

  if ((await recordDownload()) === LIVE_VERSION_DELIVERY.withdrawn) {
    return status(404);
  }
  return pdfResponse(conversionResult.value.buffer, outputName);
};

/**
 * Download a DOCX with the stella document reference injected. Returns the
 * modified file as a streamed `Response`. Only called when the user
 * explicitly asks for it: the download menu offers it as
 * "Download with reference".
 */
export const stampedDownloadHandler = async ({
  scopedDb,
  fieldId,
  organizationId,
  workspaceId,
  recordAuditEvent,
  metadata,
}: StampedDownloadHandlerProps) => {
  const rows = await fileFieldQuery(scopedDb, fieldId, workspaceId);
  const row = rows.at(0);

  if (!row) {
    return status(404);
  }

  if (row.content.type !== "file") {
    return status(400);
  }

  const content = row.content;

  if (
    !row.versionStamp ||
    !row.verificationCode ||
    !isStampableDocx(content.mimeType, content.sizeBytes) ||
    content.encrypted ||
    (metadata === "strip" && content.sizeBytes > DOCUMENT_PROPERTIES_MAX_BYTES)
  ) {
    return status(400);
  }

  const fileKey = createFileKey({
    organizationId,
    workspaceId,
    fileId: content.id,
    mimeType: content.mimeType,
  });

  const presignedUrl = getS3().presign(fileKey, {
    expiresIn: FILE_READ_URL_EXPIRY_SECONDS,
  });
  const response = await fetchWithTimeout(presignedUrl, {
    timeoutMs: STAMPED_DOWNLOAD_READ_TIMEOUT_MS,
  });

  if (!response.ok) {
    return storedFileUnreadable(storedFileUnavailable(response.status));
  }

  const bytes = await readBodyWithIdleDeadline(response, {
    idleMs: STAMPED_DOWNLOAD_READ_TIMEOUT_MS,
    maxBytes:
      metadata === "strip"
        ? DOCUMENT_PROPERTIES_MAX_BYTES
        : FILE_SIZE_LIMIT_BYTES.document,
  });
  const buffer =
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.slice().buffer;
  const versionStamp = row.versionStamp;
  const verificationCode = row.verificationCode;
  const stampResult = await Result.tryPromise({
    try: async () =>
      await injectStamp(
        buffer,
        versionStamp,
        verificationCode,
        env.FRONTEND_URL,
      ),
    catch: (cause): Error =>
      cause instanceof Error
        ? cause
        : new Error("Stamp injection failed", { cause }),
  });
  if (Result.isError(stampResult)) {
    if (
      stampResult.error instanceof DocxArchiveError ||
      stampResult.error instanceof DocxStampError
    ) {
      // The stored bytes are not a DOCX this path can read or stamp, so no
      // stamped rendition exists; answer as the metadata scrub below does.
      // The archive is the user's own upload, so this boundary classifies the
      // failure as a request the stored document cannot serve.
      observeFailure(classifyFailure(stampResult.error, "request_invalid"), {
        sink: stampedDownloadUnreadable,
        ctx: {
          phase: stampResult.error.reason,
          step: "stampedDownloadHandler.injectStamp",
        },
      });
      return status(422);
    }
    return await Promise.reject(stampResult.error);
  }
  const stamped = stampResult.value;
  const scrubbed =
    metadata === "strip"
      ? await scrubDocumentProperties({
          bytes: stamped,
          mimeType: content.mimeType,
        })
      : null;

  if (scrubbed !== null && scrubbed.status !== "scrubbed") {
    return status(422);
  }
  let body: ArrayBuffer = stamped;
  if (scrubbed !== null) {
    body =
      scrubbed.bytes.buffer instanceof ArrayBuffer &&
      scrubbed.bytes.byteOffset === 0 &&
      scrubbed.bytes.byteLength === scrubbed.bytes.buffer.byteLength
        ? scrubbed.bytes.buffer
        : scrubbed.bytes.slice().buffer;
  }

  // Record the access only once the requested rendition exists, matching the
  // presigned-download path's DOWNLOAD audit row. A failed read or transform
  // must not leave a spurious download record, and a version withdrawn while
  // it ran answers 404.
  const delivery = await recordLiveVersionDelivery({
    scopedDb,
    fieldId,
    workspaceId,
    record: async (tx) =>
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DOWNLOAD,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: row.entityId,
        metadata: {
          format: "docx",
          metadataRemoved: metadata === "strip",
          stamped: true,
        },
      }),
  });
  if (delivery === LIVE_VERSION_DELIVERY.withdrawn) {
    return status(404);
  }

  return secureDocumentResponse({
    body,
    contentLength: body.byteLength,
    contentType: content.mimeType,
    disposition: "attachment",
    fileName: sanitizeFilename(content.fileName),
  });
};
