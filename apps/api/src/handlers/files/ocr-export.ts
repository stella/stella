import type { LinkDelivery } from "@stll/api-contract/storage-link";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { status } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { auditedDownloadLink } from "@/api/lib/audited-download";
import type { SafeId } from "@/api/lib/branded-types";
import { loadCurrentOcrExport } from "@/api/lib/document-content-provenance";
import { createOcrSearchablePdfKey } from "@/api/lib/file-key";
import {
  LIVE_VERSION_DELIVERY,
  lockLiveVersionField,
  recordLiveVersionDelivery,
} from "@/api/lib/files/live-version-field";
import { deliverStorageLink } from "@/api/lib/files/storage-link-delivery";
import { getS3 } from "@/api/lib/s3";
import type { SignedDownloadSource } from "@/api/lib/s3-presign";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import type { SyntheticSessionAuthorityReader } from "@/api/lib/synthetic-principal/session-authority";
import { withTimeout } from "@/api/lib/with-timeout";
import { authorizedWorkspaceIds } from "@/api/lib/workspaces/authorized-workspace-ids";

const OCR_EXPORT_STORAGE_READ_TIMEOUT_MS = 30 * 1000;
// The client asks storage for the searchable PDF at once, by the redirect or
// by the link, so the signed URL only has to outlive that hop.
const OCR_EXPORT_URL_EXPIRY_SECONDS = 60;
export const OCR_EXPORT_FORMATS = ["searchable-pdf", "text"] as const;
type OcrExportFormat = (typeof OCR_EXPORT_FORMATS)[number];

type ReadOcrExportOptions = {
  /** How the searchable PDF is answered; the text is sent as it is. */
  delivery: LinkDelivery;
  userId: SafeId<"user">;
  source: SignedDownloadSource;
  fieldId: SafeId<"field">;
  format: OcrExportFormat;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  readSessionAuthority: SyntheticSessionAuthorityReader;
  scopedDb: ScopedDb;
  workspaceId: SafeId<"workspace">;
};

const replaceExtension = (fileName: string, suffix: string) => {
  const dotIndex = fileName.lastIndexOf(".");
  const baseName = dotIndex <= 0 ? fileName : fileName.slice(0, dotIndex);
  return sanitizeFilenamePreservingExtension(`${baseName}${suffix}`);
};

export const readOcrExport = async ({
  delivery,
  fieldId,
  format,
  userId,
  source,
  organizationId,
  recordAuditEvent,
  readSessionAuthority,
  scopedDb,
  workspaceId,
}: ReadOcrExportOptions) => {
  const loadExport = async (tx: Transaction) => {
    const authorizedIds = (
      await authorizedWorkspaceIds(tx, {
        organizationId,
        workspaceIds: [workspaceId],
      })
    ).unwrap("The scoped workspace authorization read must succeed");
    return await loadCurrentOcrExport({
      authorizedWorkspaceIds: authorizedIds,
      db: tx,
      fieldId,
      organizationId,
      workspaceId,
    });
  };
  const row = await scopedDb(loadExport);
  if (!row || row.content.type !== "file" || row.ocrRunId === null) {
    return status(404);
  }

  if (format === "searchable-pdf") {
    const fileName = replaceExtension(row.content.fileName, "-searchable.pdf");
    const s3Key = createOcrSearchablePdfKey({
      organizationId,
      workspaceId,
      runId: row.ocrRunId,
    });
    const exists = await withTimeout(async () => await getS3().exists(s3Key), {
      label: "OCR export storage lookup",
      timeoutMs: OCR_EXPORT_STORAGE_READ_TIMEOUT_MS,
    });
    if (!exists) {
      return status(404);
    }
    // The storage lookup runs between the two reads, so the export is read
    // again where the URL is signed: a link is issued only while the version
    // and its OCR run are still current. The version's share lock keeps a
    // tombstone from committing until the link is signed and audited.
    const link = await scopedDb(async (tx) => {
      const locked = await lockLiveVersionField(tx, fieldId, workspaceId);
      if (locked === null) {
        return null;
      }
      const current = await loadExport(tx);
      if (current?.ocrRunId !== row.ocrRunId) {
        return null;
      }
      return await auditedDownloadLink({
        readSessionAuthority,
        versionLock: locked.lock,
        recordAuditEvent,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        userId,
        source,
        s3Key,
        expiresInSeconds: OCR_EXPORT_URL_EXPIRY_SECONDS,
        fileName,
        organizationId,
        workspaceId,
        metadata: { fieldId, format },
      });
    });
    if (link === null) {
      return status(404);
    }
    return deliverStorageLink(delivery, link);
  }

  const text = await row.readText();
  const bytes = new TextEncoder().encode(text);
  const fileName = replaceExtension(row.content.fileName, ".txt");
  const textDelivery = await recordLiveVersionDelivery({
    scopedDb,
    fieldId,
    workspaceId,
    record: async (tx) =>
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DOWNLOAD,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: row.entityId,
        metadata: { fieldId, format },
      }),
  });
  if (textDelivery === LIVE_VERSION_DELIVERY.withdrawn) {
    return status(404);
  }
  return secureDocumentResponse({
    body: bytes,
    contentLength: bytes.byteLength,
    contentType: "text/plain; charset=utf-8",
    disposition: "attachment",
    fileName,
  });
};
