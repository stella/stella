import { Result } from "better-result";

import {
  DOCX_MIME_TYPE,
  PPTX_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { classifyFailure } from "@stll/errors";
import { sha256Hex } from "@stll/sha256/bun";

import {
  canRecoverDrafts,
  eligibleDrafts,
} from "@/api/handlers/entities/recovery-drafts/eligible";
import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { desktopEditMimeTypeForFileType } from "@/api/lib/desktop-edit-file-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createFileKey } from "@/api/lib/file-key";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import {
  S3ObjectMissingError,
  S3ObjectRefusedError,
} from "@/api/lib/s3-presign";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { withTimeout } from "@/api/lib/with-timeout";

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  description:
    "Download a saved draft as a separate attachment after removal of a matter member. The original document and version history are unchanged.",
  permissions: { workspace: ["read"], organizationSettings: ["update"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  transport: {
    type: "file-response",
    response: {
      mediaTypes: [DOCX_MIME_TYPE, XLSX_MIME_TYPE, PPTX_MIME_TYPE] as const,
    },
    alternative: {
      type: "none",
      reason:
        "Unpublished document drafts are downloaded only by administrators through the document history.",
    },
  },
  params: workspaceParams({
    entityId: resourceIdSchema("entity"),
    sessionId: resourceIdSchema("desktopEditSession"),
  }),
} satisfies WorkspaceHandlerConfig;

const storageFailureReason = (cause: unknown) => {
  if (S3ObjectMissingError.is(cause)) {
    return "storage_object_missing";
  }
  if (S3ObjectRefusedError.is(cause)) {
    return "storage_access_denied";
  }
  return "upstream_unavailable";
};

const missingDraft = () =>
  Result.err(
    new HandlerError({
      status: 404,
      code: "target_file_not_found",
      message: "Draft not found",
    }),
  );

export const createDraftDownload = (read = readTenantStoredFile) =>
  createSafeHandler(
    config,
    async function* ({
      memberRole,
      safeDb,
      workspaceId,
      params,
      session,
      user,
      recordAuditEvent,
      request,
    }) {
      if (!canRecoverDrafts(memberRole)) {
        return Result.err(
          new HandlerError({ status: 403, message: "Forbidden" }),
        );
      }
      const { entityId, sessionId } = params;
      const target = {
        workspaceId,
        entityId,
        sessionId,
        userId: user.id,
        organizationId: session.activeOrganizationId,
      };
      const drafts = yield* Result.await(
        safeDb(async (tx) => await eligibleDrafts(tx, target)),
      );
      const draft = drafts.at(0);
      if (!draft) {
        return missingDraft();
      }
      const scope = {
        workspaceId,
        organizationId: session.activeOrganizationId,
      };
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
      // Never hold row locks during storage I/O. Recheck under lock before
      // granting delivery so a concurrent withdrawal wins over a stale read.
      const granted = yield* Result.await(
        safeDb(async (tx) => {
          const current = (await eligibleDrafts(tx, target, draft.fieldId)).at(
            0,
          );
          if (
            !current ||
            current.fileId !== draft.fileId ||
            current.hash !== draft.hash
          ) {
            return false;
          }
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.DOWNLOAD,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
            resourceId: entityId,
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
          fileName: sanitizeFilename(`draft-${draft.id}-${draft.fileName}`),
          additionalHeaders: { [CACHE_CONTROL_HEADER]: PRIVATE_CACHE_CONTROL },
        }),
      );
    },
  );

export default createDraftDownload();
