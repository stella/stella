import { Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { classifyFailure } from "@stll/errors";
import { sha256Hex } from "@stll/sha256/bun";

import { UNSAVED_COPY_MIME_TYPES } from "@/api/db/schema";
import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { readOwnUnsavedCopy } from "@/api/lib/entities/unsaved-document-copies";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import { unsavedCopyObjectKey } from "@/api/lib/files/unsaved-copy-object-key";
import { storageFailureReason } from "@/api/lib/s3-presign";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { withTimeout } from "@/api/lib/with-timeout";

import { unsavedCopyRevisionFieldSchema } from "./schema";

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  contentDelivery: { type: "audited" },
  description:
    "Download one of the caller's own unsaved copies of a document. The document and its versions are unchanged.",
  permissions: { workspace: ["read"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  transport: {
    type: "file-response",
    response: {
      mediaTypes: [DOCX_MIME_TYPE, "application/json"] as const,
    },
    alternative: {
      type: "none",
      reason: "Only the editor that kept the text turns it back into a file.",
    },
  },
  query: v.strictObject({ revision: unsavedCopyRevisionFieldSchema }),
  params: workspaceParams({
    entityId: resourceIdSchema("entity"),
    copyId: resourceIdSchema("unsavedDocumentCopy"),
  }),
} satisfies WorkspaceHandlerConfig;

const missingCopy = () =>
  Result.err(
    new HandlerError({
      status: 404,
      code: "unsaved_copy_not_found",
      message: "Unsaved copy not found",
    }),
  );

const createUnsavedCopyDownload = (read = readTenantStoredFile) =>
  createSafeHandler(
    config,
    async function* ({
      safeDb,
      workspaceId,
      params: { copyId, entityId },
      query: { revision },
      session,
      user,
      recordAuditEvent,
      request,
    }) {
      const storage = {
        workspaceId,
        organizationId: session.activeOrganizationId,
      };
      const scope = { ...storage, entityId, copyId, userId: user.id };
      const copy = yield* Result.await(
        safeDb(async (tx) => await readOwnUnsavedCopy(tx, scope)),
      );
      if (copy?.revision !== revision) {
        return missingCopy();
      }
      const mimeType = UNSAVED_COPY_MIME_TYPES[copy.format];
      const file = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await withTimeout(
              async (signal) =>
                await read({
                  key: unsavedCopyObjectKey({ ...storage, ...copy }),
                  scope: storage,
                  mimeType,
                  signal: AbortSignal.any([signal, request.signal]),
                }),
              { label: "Unsaved copy storage read", timeoutMs: 30_000 },
            ),
          catch: (cause) =>
            classifyFailure(
              new HandlerError({
                status: 500,
                message: "Unsaved copy could not be read",
                cause,
              }),
              storageFailureReason(cause),
            ),
        }),
      );
      const { bytes } = file;
      if (
        bytes.byteLength !== copy.sizeBytes ||
        sha256Hex(new Uint8Array(bytes)) !== copy.sha256Hex
      ) {
        return Result.err(
          classifyFailure(
            new HandlerError({
              status: 500,
              message: "Unsaved copy could not be verified",
            }),
            "response_invalid",
          ),
        );
      }
      // Storage is read without a lock; access that ended meanwhile wins.
      const granted = yield* Result.await(
        safeDb(async (tx) => {
          const current = await readOwnUnsavedCopy(tx, scope);
          if (current?.fileId !== copy.fileId) {
            return false;
          }
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.DOWNLOAD,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
            resourceId: entityId,
            metadata: {
              unsavedCopyId: copyId,
              mimeType,
              source: "unsaved_copy",
            },
          });
          return true;
        }),
      );
      if (!granted) {
        return missingCopy();
      }
      return Result.ok(
        secureDocumentResponse({
          body: bytes,
          contentLength: bytes.byteLength,
          contentType: mimeType,
          disposition: "attachment",
          fileName: sanitizeFilename(copy.fileName),
          additionalHeaders: { [CACHE_CONTROL_HEADER]: PRIVATE_CACHE_CONTROL },
        }),
      );
    },
  );

export default createUnsavedCopyDownload();
