import { Result } from "better-result";
import * as v from "valibot";

import {
  DOCUMENT_PROPERTY_MIME_TYPES,
  hasDocumentProperties,
} from "@stll/api-contract";
import type { AUTHORED_DOCUMENT_PROPERTY_KEYS } from "@stll/api-contract";
import {
  filePartIdSchema,
  parseFilePartId,
} from "@stll/api-contract/file-parts";
import { MARKED_PDF_EXPORT_MODES } from "@stll/api-contract/marked-pdf-export";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { linkDeliveryQuerySchema } from "@stll/api-contract/storage-link";

import { readDocumentProperties } from "@/api/handlers/files/document-properties";
import {
  printPdfHandler,
  readEmailHtmlPreviewHandler,
  readEmailPartHtmlPreview,
  STAMPED_DOWNLOAD_METADATA,
  stampedDownloadHandler,
} from "@/api/handlers/files/get";
import { readMarkedDownload } from "@/api/handlers/files/marked-download";
import {
  OCR_EXPORT_FORMATS,
  readOcrExport,
} from "@/api/handlers/files/ocr-export";
import { readScrubbedDownload } from "@/api/handlers/files/scrubbed-download";
import { updateDocumentProperties } from "@/api/handlers/files/update-document-properties";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { checkDemoAccountOperation } from "@/api/lib/auth/demo-account";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  readFileHandler,
  readFilePartUrlHandler,
} from "@/api/lib/files/read-file";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import { callerDownloadSource } from "@/api/lib/s3-presign";

export const readFileEndpoint = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    contentDelivery: { type: "audited" },
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    access: "read",
    mcp: { type: "internal", reason: "upload_mechanics" },
    query: v.object({
      purpose: v.picklist(["download", "display", "native-display"]),
      /** A part of the file, such as `attachment:0`; the file itself when omitted. */
      part: v.optional(filePartIdSchema),
    }),
    params: workspaceParams({ fieldId: resourceIdSchema("field") }),
  } satisfies WorkspaceHandlerConfig,
  async function* ({
    params: { fieldId },
    query: { purpose, part: partId },
    user,
    scopedDb,
    session,
    workspaceId,
    recordAuditEvent,
  }) {
    if (purpose === "download") {
      yield* checkDemoAccountOperation(user.email);
    }
    const part = partId === undefined ? null : parseFilePartId(partId);
    const caller = {
      fieldId,
      userId: user.id,
      source: callerDownloadSource(session),
      organizationId: session.activeOrganizationId,
      workspaceId,
      purpose,
      scopedDb,
      recordAuditEvent,
      readSessionAuthority: ownerSyntheticSessionAuthorityReader,
    };
    const response =
      part === null
        ? yield* Result.await(
            Result.tryPromise(async () => await readFileHandler(caller)),
          )
        : yield* yield* Result.await(
            Result.tryPromise(
              async () => await readFilePartUrlHandler({ ...caller, part }),
            ),
          );

    return Result.ok(response);
  },
);

export const readEmailHtmlPreviewEndpoint = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    contentDelivery: {
      type: "none",
      reason: "Returns parsed email preview data rather than a file grant.",
    },
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    access: "read",
    mcp: { type: "internal", reason: "upload_mechanics" },
    query: v.object({
      /** An email that is a part of the file, such as `message:3`. */
      part: v.optional(filePartIdSchema),
    }),
    params: workspaceParams({ fieldId: resourceIdSchema("field") }),
  } satisfies WorkspaceHandlerConfig,
  async function* ({
    params: { fieldId },
    query: { part: partId },
    scopedDb,
    session,
    workspaceId,
    recordAuditEvent,
  }) {
    if (partId !== undefined) {
      const part = parseFilePartId(partId);
      if (part === null) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "The file has no such part",
          }),
        );
      }
      const preview = yield* Result.await(
        Result.tryPromise(
          async () =>
            await readEmailPartHtmlPreview({
              fieldId,
              organizationId: session.activeOrganizationId,
              workspaceId,
              scopedDb,
              recordAuditEvent,
              part,
            }),
        ),
      );
      return Result.ok(yield* preview);
    }
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readEmailHtmlPreviewHandler({
            fieldId,
            organizationId: session.activeOrganizationId,
            workspaceId,
            scopedDb,
            recordAuditEvent,
          }),
      ),
    );

    return Result.ok(response);
  },
);

export const printPdfEndpoint = createSafeHandler(
  {
    responseMediaType: PDF_MIME_TYPE,
    effect: "write",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.standard,
    contentDelivery: { type: "audited" },
    permissions: { workspace: ["read"] },
    access: "read",
    mcp: { type: "internal", reason: "upload_mechanics" },
    params: workspaceParams({ fieldId: resourceIdSchema("field") }),
  } satisfies WorkspaceHandlerConfig,
  async function* ({
    params: { fieldId },
    scopedDb,
    session,
    workspaceId,
    recordAuditEvent,
  }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await printPdfHandler({
            fieldId,
            organizationId: session.activeOrganizationId,
            workspaceId,
            scopedDb,
            recordAuditEvent,
          }),
      ),
    );

    return Result.ok(response);
  },
);

export const stampedDownloadEndpoint = createSafeHandler(
  {
    transport: {
      type: "file-response",
      response: { mediaTypes: [DOCX_MIME_TYPE] as const },
      alternative: {
        type: "none",
        reason:
          "Only the stamped download renders the document with its stamp.",
      },
    },
    effect: "write",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.standard,
    contentDelivery: { type: "audited" },
    permissions: { workspace: ["read"] },
    access: "read",
    mcp: { type: "internal", reason: "upload_mechanics" },
    params: workspaceParams({ fieldId: resourceIdSchema("field") }),
    query: v.object({ metadata: v.picklist(STAMPED_DOWNLOAD_METADATA) }),
  } satisfies WorkspaceHandlerConfig,
  async function* ({
    params: { fieldId },
    query: { metadata },
    scopedDb,
    session,
    workspaceId,
    recordAuditEvent,
  }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await stampedDownloadHandler({
            fieldId,
            organizationId: session.activeOrganizationId,
            workspaceId,
            scopedDb,
            recordAuditEvent,
            metadata,
          }),
      ),
    );

    return Result.ok(response);
  },
);

export const readDocumentPropertiesEndpoint = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    contentDelivery: {
      type: "none",
      reason: "Returns document metadata rather than file bytes.",
    },
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "upload_mechanics" },
    access: "read",
    params: workspaceParams({ fieldId: resourceIdSchema("field") }),
  } satisfies WorkspaceHandlerConfig,
  async function* ({
    memberRole,
    params: { fieldId },
    scopedDb,
    session,
    workspaceId,
    recordAuditEvent,
  }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readDocumentProperties({
            canUpdateEntity: hasMemberPermission(memberRole, {
              entity: ["update"],
            }),
            fieldId,
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            scopedDb,
            workspaceId,
          }),
      ),
    );

    return Result.ok(response);
  },
);

/** These are labels, not document text. */
const DOCUMENT_PROPERTY_MAX_LENGTH = 1000;

const documentPropertyValue = v.exactOptional(
  v.pipe(v.string(), v.maxLength(DOCUMENT_PROPERTY_MAX_LENGTH)),
);

/**
 * Written out rather than derived from the key list, because the route infers
 * the handler's body type from this literal and a computed object erases it. The
 * `satisfies` binds it to the contract, so a new authored key fails to compile
 * here instead of silently becoming unwritable.
 */
const AUTHORED_PROPERTY_BODY = {
  title: documentPropertyValue,
  subject: documentPropertyValue,
  description: documentPropertyValue,
  keywords: documentPropertyValue,
  category: documentPropertyValue,
  contentStatus: documentPropertyValue,
  author: documentPropertyValue,
  lastModifiedBy: documentPropertyValue,
  company: documentPropertyValue,
  manager: documentPropertyValue,
} satisfies Record<
  (typeof AUTHORED_DOCUMENT_PROPERTY_KEYS)[number],
  typeof documentPropertyValue
>;

export const updateDocumentPropertiesEndpoint = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    contentDelivery: {
      type: "none",
      reason: "Updates document metadata without delivering a file.",
    },
    permissions: { entity: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "upload_mechanics" },
    params: workspaceParams({ fieldId: resourceIdSchema("field") }),
    // A partial patch: only the named properties change, and an empty string
    // clears one. Omitting a key leaves whatever the document already carried.
    body: v.object({ ...AUTHORED_PROPERTY_BODY }),
  } satisfies WorkspaceHandlerConfig,
  async function* ({
    body,
    params: { fieldId },
    safeDb,
    scopedDb,
    session,
    user,
    workspaceId,
    recordAuditEvent,
  }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await updateDocumentProperties({
            fieldId,
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            safeDb,
            scopedDb,
            userId: user.id,
            values: body,
            workspaceId,
          }),
      ),
    );

    return Result.ok(response);
  },
);

export const scrubbedDownloadEndpoint = createSafeHandler(
  {
    transport: {
      type: "file-response",
      response: {
        mediaTypes: Object.keys(DOCUMENT_PROPERTY_MIME_TYPES).filter(
          hasDocumentProperties,
        ),
      },
      alternative: {
        type: "none",
        reason:
          "Only the scrubbed download removes embedded properties from the returned file.",
      },
    },
    effect: "write",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.standard,
    contentDelivery: { type: "audited" },
    permissions: { workspace: ["read"] },
    mcp: { type: "internal", reason: "upload_mechanics" },
    access: "read",
    params: workspaceParams({ fieldId: resourceIdSchema("field") }),
  } satisfies WorkspaceHandlerConfig,
  async function* ({
    params: { fieldId },
    scopedDb,
    session,
    workspaceId,
    recordAuditEvent,
  }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readScrubbedDownload({
            fieldId,
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            scopedDb,
            workspaceId,
          }),
      ),
    );

    return Result.ok(response);
  },
);

/**
 * A PDF as uploaded, with the caller's visible marks appended as PDF
 * annotations as `mode` says (highlights alone, or with comments and author
 * names); the stored bytes unchanged when the file cannot take them without
 * harm.
 */
export const markedDownloadEndpoint = createSafeHandler(
  {
    responseMediaType: PDF_MIME_TYPE,
    effect: "write",
    contract: "patch",
    requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    contentDelivery: { type: "audited" },
    permissions: { workspace: ["read"] },
    mcp: { type: "internal", reason: "upload_mechanics" },
    access: "read",
    params: workspaceParams({ fieldId: resourceIdSchema("field") }),
    query: v.object({ mode: v.picklist(MARKED_PDF_EXPORT_MODES) }),
  } satisfies WorkspaceHandlerConfig,
  async function* ({
    params: { fieldId },
    query: { mode },
    recordAuditEvent,
    request,
    safeDb,
    scopedDb,
    session,
    user,
    workspaceId,
  }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    // The plain Download of a PDF, so the same refusal as the uploaded bytes.
    yield* checkDemoAccountOperation(user.email);
    return yield* readMarkedDownload({
      budget,
      fieldId,
      mode,
      organizationId: session.activeOrganizationId,
      recordAuditEvent,
      requestSignal: request.signal,
      safeDb,
      scopedDb,
      userId: user.id,
      workspaceId,
    });
  },
);

export const ocrExportEndpoint = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.standard,
    contentDelivery: { type: "audited" },
    permissions: { workspace: ["read"] },
    mcp: { type: "internal", reason: "upload_mechanics" },
    access: "read",
    query: v.object({
      ...linkDeliveryQuerySchema.entries,
      format: v.picklist(OCR_EXPORT_FORMATS),
    }),
    params: workspaceParams({ fieldId: resourceIdSchema("field") }),
  } satisfies WorkspaceHandlerConfig,
  async function* ({
    params: { fieldId },
    query: { delivery, format },
    scopedDb,
    session,
    user,
    workspaceId,
    recordAuditEvent,
  }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readOcrExport({
            delivery,
            readSessionAuthority: ownerSyntheticSessionAuthorityReader,
            fieldId,
            format,
            userId: user.id,
            source: callerDownloadSource(session),
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            scopedDb,
            workspaceId,
          }),
      ),
    );
    return Result.ok(response);
  },
);
