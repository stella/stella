import {
  DOCUMENT_PROPERTIES_MAX_BYTES,
  hasDocumentProperties,
} from "@stll/api-contract";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { status } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { scrubDocumentProperties } from "@/api/lib/files/document-properties";
import {
  fileFieldQuery,
  LIVE_VERSION_DELIVERY,
  recordLiveVersionDelivery,
} from "@/api/lib/files/live-version-field";
import { createFileKey } from "@/api/lib/files/utils";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { withTimeout } from "@/api/lib/with-timeout";

const SCRUBBED_DOWNLOAD_READ_TIMEOUT_MS = 30 * 1000;

type ScrubbedDownloadOptions = {
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  scopedDb: ScopedDb;
  workspaceId: SafeId<"workspace">;
};

/**
 * Download a copy of the file with its embedded authoring metadata removed.
 *
 * The stored version is untouched: the matter keeps the original bytes, their
 * sha256 and their place in the version chain, and only the copy that leaves
 * is cleaned. A file this endpoint cannot clean is refused outright rather than
 * returned as-is, because a download labelled "without metadata" that quietly
 * still carries it is worse than no feature at all.
 */
export const readScrubbedDownload = async ({
  fieldId,
  organizationId,
  recordAuditEvent,
  scopedDb,
  workspaceId,
}: ScrubbedDownloadOptions) => {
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
    content.encrypted ||
    !hasDocumentProperties(content.mimeType) ||
    content.sizeBytes > DOCUMENT_PROPERTIES_MAX_BYTES
  ) {
    return status(400);
  }

  const bytes = await withTimeout(
    async (signal) =>
      (
        await readStoredFile({
          key: createFileKey({
            organizationId,
            workspaceId,
            fileId: content.id,
            mimeType: content.mimeType,
          }),
          mimeType: content.mimeType,
          signal,
        })
      ).bytes,
    {
      label: "Scrubbed download storage read",
      timeoutMs: SCRUBBED_DOWNLOAD_READ_TIMEOUT_MS,
    },
  );

  const scrubbed = await scrubDocumentProperties({
    bytes,
    mimeType: content.mimeType,
  });

  if (scrubbed.status !== "scrubbed") {
    return status(422);
  }

  // Record the DOWNLOAD only once the cleaned bytes exist, matching the
  // presigned and stamped paths: a failed storage read or scrub must not leave
  // a download in the trail that never happened, and a version withdrawn
  // while it ran answers 404.
  const delivery = await recordLiveVersionDelivery({
    scopedDb,
    fieldId,
    workspaceId,
    record: async (tx) =>
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DOWNLOAD,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: row.entityId,
        metadata: { fieldId, mimeType: content.mimeType, scrubbed: true },
      }),
  });
  if (delivery === LIVE_VERSION_DELIVERY.withdrawn) {
    return status(404);
  }

  // Reuse the backing ArrayBuffer directly when the view spans it exactly;
  // copy only when the scrubber returned a partial or shared-buffer view.
  const body =
    scrubbed.bytes.buffer instanceof ArrayBuffer &&
    scrubbed.bytes.byteOffset === 0 &&
    scrubbed.bytes.byteLength === scrubbed.bytes.buffer.byteLength
      ? scrubbed.bytes.buffer
      : scrubbed.bytes.slice().buffer;

  return secureDocumentResponse({
    body,
    contentLength: body.byteLength,
    contentType: content.mimeType,
    disposition: "attachment",
    fileName: sanitizeFilename(content.fileName),
  });
};
