import { Result } from "better-result";

import {
  DOCX_MIME_TYPE,
  PPTX_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { classifyFailure } from "@stll/errors";
import { sha256Hex } from "@stll/sha256/bun";

import type { SafeDb } from "@/api/db/safe-db-types";
import { eligibleDrafts } from "@/api/handlers/entities/recovery-drafts/eligible";
import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { desktopEditMimeTypeForFileType } from "@/api/lib/desktop-edit-file-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createFileKey } from "@/api/lib/file-key";
import type { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import { storageFailureReason } from "@/api/lib/s3-presign";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { withTimeout } from "@/api/lib/with-timeout";

export const RECOVERY_DRAFT_TRANSPORT = {
  type: "file-response",
  response: {
    mediaTypes: [DOCX_MIME_TYPE, XLSX_MIME_TYPE, PPTX_MIME_TYPE] as const,
  },
  alternative: {
    type: "none",
    reason:
      "A kept draft is downloaded only by the person who wrote it or an administrator, in the application.",
  },
} as const;

const missingDraft = () =>
  Result.err(
    new HandlerError({
      status: 404,
      code: "target_file_not_found",
      message: "Draft not found",
    }),
  );

type DeliverDraftOptions = {
  read: typeof readTenantStoredFile;
  safeDb: SafeDb;
  recordAuditEvent: AuditRecorder;
  request: Request;
  target: {
    organizationId: SafeId<"organization">;
    workspaceId: SafeId<"workspace">;
    /** Absent for a draft opened from its matter. */
    entityId?: SafeId<"entity">;
    sessionId: SafeId<"desktopEditSession">;
    userId: SafeId<"user">;
  };
};

/** Hand a kept draft over as a separate file; no version is written. */
export const deliverRecoveryDraft = async function* ({
  read,
  safeDb,
  recordAuditEvent,
  request,
  target,
}: DeliverDraftOptions) {
  const { organizationId, workspaceId, entityId, sessionId } = target;
  const drafts = yield* Result.await(
    safeDb(async (tx) => await eligibleDrafts(tx, target)),
  );
  const draft = drafts.at(0);
  if (!draft) {
    return missingDraft();
  }
  const scope = { workspaceId, organizationId };
  const mimeType = desktopEditMimeTypeForFileType(draft.fileType);
  const key = createFileKey({ ...scope, fileId: draft.fileId, mimeType });
  const file = yield* Result.await(
    Result.tryPromise({
      try: async () =>
        await withTimeout(
          async (signal) =>
            await read({
              key,
              scope,
              mimeType,
              signal: AbortSignal.any([signal, request.signal]),
            }),
          { label: "Draft recovery storage read", timeoutMs: 30_000 },
        ),
      catch: (cause) =>
        classifyFailure(
          new HandlerError({
            status: 500,
            message: "Draft could not be read",
            cause,
          }),
          storageFailureReason(cause),
        ),
    }),
  );
  const bytes = file.bytes;
  if (
    bytes.byteLength !== draft.sizeBytes ||
    sha256Hex(new Uint8Array(bytes)) !== draft.hash
  ) {
    return Result.err(
      classifyFailure(
        new HandlerError({
          status: 500,
          message: "Draft content could not be verified",
        }),
        "response_invalid",
      ),
    );
  }
  // Never hold row locks during storage I/O. Access may have ended meanwhile,
  // so it is held and asked for again before the file is handed over.
  const granted = yield* Result.await(
    safeDb(async (tx) => {
      const current = (await eligibleDrafts(tx, target)).at(0);
      if (
        !current ||
        current.fileId !== draft.fileId ||
        current.hash !== draft.hash
      ) {
        return false;
      }
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DOWNLOAD,
        ...(entityId === undefined
          ? {
              resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
              resourceId: sessionId,
            }
          : { resourceType: AUDIT_RESOURCE_TYPE.ENTITY, resourceId: entityId }),
        metadata: { sessionId, mimeType, source: "revoked_edit_session" },
      });
      return true;
    }),
  );
  if (!granted) {
    return missingDraft();
  }
  return Result.ok(
    secureDocumentResponse({
      body: bytes,
      contentLength: bytes.byteLength,
      contentType: mimeType,
      disposition: "attachment",
      fileName: sanitizeFilenamePreservingExtension(
        `draft-${draft.id}-${draft.fileName}`,
      ),
      additionalHeaders: { [CACHE_CONTROL_HEADER]: PRIVATE_CACHE_CONTROL },
    }),
  );
};
