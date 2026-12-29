import { Result } from "better-result";
import * as v from "valibot";

import {
  DOCUMENT_TOO_LARGE_ERROR_CODE,
  ENCRYPTED_CONTENT_ERROR_CODE,
} from "@stll/api-contract";
import { desktopRunnerAttachmentPath } from "@stll/api-contract/desktop-runner";
import {
  encodeLocalRunDocument,
  LOCAL_RUN_DOCUMENT_HEADER,
  LOCAL_RUN_DOCUMENT_MAX_BYTES,
  LOCAL_RUN_DOCUMENT_MAX_BYTES_PARAM,
  localRunHoldsFile,
} from "@stll/api-contract/local-run-documents";
import { classifyFailure } from "@stll/errors";

import type { EntityKind, FieldContent } from "@/api/db/schema-validators";
import type { readOpenLocalRunThread } from "@/api/handlers/chat/local-run-plan";
import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import { ACCOUNT_ACCESS, createSafeTokenHandler } from "@/api/lib/api-handlers";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { CONTENT_DELIVERY_AUDIT_ACTION } from "@/api/lib/audited-download";
import type { VerifyBearerToken } from "@/api/lib/auth/oauth-token-verification";
import type { SafeId } from "@/api/lib/branded-types";
import {
  readThreadStoredContentSendModeOnTx,
  THREAD_STORED_CONTENT_SEND_MODE,
} from "@/api/lib/chat/thread-stored-content-send-mode";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  LIVE_VERSION_DELIVERY,
  recordLiveVersionDelivery,
} from "@/api/lib/files/live-version-field";
import { openWithinDeadline } from "@/api/lib/files/storage-open-deadline";
import { createFileKey } from "@/api/lib/files/utils";
import { openS3ObjectStreamWithSignal } from "@/api/lib/s3";
import { brandPersistedEntityId } from "@/api/lib/safe-id-boundaries";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { findExtractionFileFieldRow } from "@/api/lib/search/types";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { resolveMcpSessionContext } from "@/api/mcp/context";
import { hasEffectiveAuthority } from "@/api/mcp/effective-authority";

import {
  type ResolveRunContext,
  type RunCallerDependencies,
  verifyRunCallerWith,
} from "./upload";

const STORAGE_OPEN_TIMEOUT_MS = 30_000;
const READ_SCOPE = "stella:read";
const MAX_BYTES_DIGITS = 15;

/** What handing a run a document's file takes of the member's context. */
type RunDocumentContext = Pick<
  Awaited<ReturnType<typeof resolveMcpSessionContext>>,
  | "accessibleWorkspaceIds"
  | "credentialPermissions"
  | "grantedScopes"
  | "memberRole"
  | "recordAuditEvent"
  | "safeDb"
  | "scopedDb"
>;

export type RunDocumentDependencies = {
  /** The bearer verifier; the provider's own in production. */
  verifyToken?: VerifyBearerToken;
  resolveContext?: ResolveRunContext<RunDocumentContext>;
  readRunThread?: typeof readOpenLocalRunThread;
  admissionDb?: RunCallerDependencies["admissionDb"];
  openObject?: typeof openS3ObjectStreamWithSignal;
};

/** Also for a document of a matter the member or the run does not reach. */
const notFound = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "Document not found or not accessible",
    hint: "Take the id from list_documents or a search result.",
  });

const forbidden = (message: string, hint?: string) =>
  new HandlerError({
    status: 403,
    code: "forbidden",
    message,
    ...(hint === undefined ? {} : { hint }),
  });

type DocumentField = {
  id: SafeId<"field">;
  propertyId: SafeId<"property">;
  content: FieldContent;
};

/** The current version's file, or why this document has none to copy. */
const originalFileOf = ({
  currentVersion: version,
  kind,
}: {
  kind: EntityKind;
  currentVersion: {
    id: SafeId<"entityVersion">;
    fields: DocumentField[];
  } | null;
}) => {
  if (kind === "folder") {
    return Result.err(
      new HandlerError({
        status: 422,
        code: "validation_error",
        message: "This is a folder, not a document",
        issues: [{ path: "documentId", message: "Names a folder" }],
        hint: "List its documents with list_documents and pass their ids.",
      }),
    );
  }
  const field = version && findExtractionFileFieldRow(version.fields);
  if (!version || !field) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: "validation_error",
        message: "This document has no file",
        issues: [{ path: "documentId", message: "Has no original file" }],
        hint: "Read it with read_document.",
      }),
    );
  }
  return field.content.encrypted
    ? Result.err(
        new HandlerError({
          status: 422,
          code: ENCRYPTED_CONTENT_ERROR_CODE,
          message: "The file is protected with a password, so it is not copied",
          hint: "Ask the member for a copy without the password.",
        }),
      )
    : Result.ok({ version, field });
};

/**
 * Sends a run on the member's computer the original file of one document: the
 * bytes themselves, so nothing is handed out that could outlive the member's
 * access or the run. Each request is answered on what holds then: the run is
 * open, the chat is not anonymized, the member reaches the matter. A file the
 * computer already holds is only described, and recorded as no delivery.
 */
export const createReadRunDocumentFile = ({
  openObject = openS3ObjectStreamWithSignal,
  resolveContext = resolveMcpSessionContext,
  ...caller
}: RunDocumentDependencies = {}) =>
  createSafeTokenHandler(
    {
      effect: "write",
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      contentDelivery: { type: "audited" },
      mcp: { type: "internal", reason: "upload_mechanics" },
      params: v.object({
        runId: v.pipe(v.string(), v.uuid()),
        documentId: v.pipe(v.string(), v.uuid()),
      }),
      query: v.object({
        [LOCAL_RUN_DOCUMENT_MAX_BYTES_PARAM]: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(MAX_BYTES_DIGITS),
            v.regex(/^\d+$/u),
            v.transform(Number),
          ),
        ),
      }),
    },
    verifyRunCallerWith<RunDocumentContext>({
      ...caller,
      resolveContext,
      runTokenUse: "call",
    }),
    async function* ({ caller: run, params, query, request }) {
      const { organizationId, recordAuditEvent, safeDb, scopedDb, threadId } =
        run;
      if (
        !run.grantedScopes.includes(READ_SCOPE) ||
        !hasEffectiveAuthority(run, { workspace: ["read"] })
      ) {
        return Result.err(forbidden("This run may not read documents"));
      }
      const documentId = brandPersistedEntityId(params.documentId);
      const { sendMode, document } = yield* Result.await(
        safeDb(async (tx) => ({
          sendMode: await readThreadStoredContentSendModeOnTx({ threadId, tx }),
          document:
            run.accessibleWorkspaceIds.length === 0
              ? undefined
              : await tx.query.entities.findFirst({
                  where: {
                    id: { eq: documentId },
                    workspaceId: { in: [...run.accessibleWorkspaceIds] },
                  },
                  columns: { kind: true, workspaceId: true },
                  with: {
                    currentVersion: {
                      columns: { id: true },
                      with: {
                        // SAFETY: one version's fields, bounded by
                        // LIMITS.propertiesCount via the unique
                        // (propertyId, entityVersionId) index.
                        fields: {
                          columns: {
                            id: true,
                            propertyId: true,
                            content: true,
                          },
                        },
                      },
                    },
                  },
                }),
        })),
      );
      if (document === undefined) {
        return Result.err(notFound());
      }
      // Read for every file: the chat may have changed since the run began.
      if (sendMode === THREAD_STORED_CONTENT_SEND_MODE.anonymized) {
        return Result.err(
          forbidden(
            "This chat is anonymized, so no original file is copied for it",
            "Work with the text stella's tools return.",
          ),
        );
      }
      const { version, field } = yield* originalFileOf(document);
      const { content, id: fieldId } = field;
      const { workspaceId } = document;

      const fileName = sanitizeFilename(content.fileName);
      const described = encodeLocalRunDocument({
        documentId,
        matterId: workspaceId,
        versionId: version.id,
        fileId: content.id,
        name: fileName,
        path: desktopRunnerAttachmentPath(content.id, fileName),
        sizeBytes: content.sizeBytes,
        sha256: content.sha256Hex,
        scanWarnings: content.scanWarnings,
      });
      const headers = {
        [CACHE_CONTROL_HEADER]: PRIVATE_CACHE_CONTROL,
        ETag: `"${content.id}"`,
        [LOCAL_RUN_DOCUMENT_HEADER]: described,
      };
      if (localRunHoldsFile(request.headers.get("if-none-match"), content.id)) {
        return Result.ok(new Response(null, { status: 304, headers }));
      }
      const maxBytes = Math.min(
        LOCAL_RUN_DOCUMENT_MAX_BYTES,
        query[LOCAL_RUN_DOCUMENT_MAX_BYTES_PARAM] ??
          LOCAL_RUN_DOCUMENT_MAX_BYTES,
      );
      if (content.sizeBytes > maxBytes) {
        return Result.err(
          new HandlerError({
            status: 413,
            code: DOCUMENT_TOO_LARGE_ERROR_CODE,
            message: `The file has ${String(content.sizeBytes)} bytes, more than the ${String(maxBytes)} that can be copied now`,
          }),
        );
      }

      const opened = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await openWithinDeadline({
              open: async (signal) =>
                await openObject(
                  createFileKey({
                    organizationId,
                    workspaceId,
                    fileId: content.id,
                    mimeType: content.mimeType,
                  }),
                  signal,
                ),
              signal: request.signal,
              timeoutMs: STORAGE_OPEN_TIMEOUT_MS,
            }),
          catch: (cause) =>
            classifyFailure(
              new HandlerError({
                status: 502,
                code: "upstream_unavailable",
                message: "The stored file could not be read",
                hint: "Call the tool again.",
                retryable: true,
                cause,
              }),
              "upstream_unavailable",
            ),
        }),
      );
      // Recorded under the version's share lock, which ends before the bytes
      // are sent: a slow computer never holds a withdrawal back.
      const delivery = await Result.tryPromise(
        async () =>
          await recordLiveVersionDelivery({
            scopedDb,
            fieldId,
            workspaceId,
            record: async (tx) =>
              await recordAuditEvent(tx, {
                action: CONTENT_DELIVERY_AUDIT_ACTION.attachment,
                resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
                resourceId: documentId,
                workspaceId,
                metadata: {
                  fieldId,
                  fileName,
                  destination: "local_run",
                  runId: params.runId,
                },
              }),
          }),
      );
      if (Result.isError(delivery)) {
        await opened.body.cancel();
        return Result.err(delivery.error);
      }
      if (delivery.value === LIVE_VERSION_DELIVERY.withdrawn) {
        await opened.body.cancel();
        return Result.err(notFound());
      }
      return Result.ok(
        secureDocumentResponse({
          body: opened.body,
          ...(opened.contentLength === undefined
            ? {}
            : { contentLength: opened.contentLength }),
          contentType: content.mimeType,
          disposition: "attachment",
          fileName,
          additionalHeaders: headers,
        }),
      );
    },
  );

const readRunDocumentFile = createReadRunDocumentFile();

export default readRunDocumentFile;
