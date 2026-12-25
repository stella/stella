import { panic, Result } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import { sha256Hex } from "@stll/sha256/bun";

import { printPdfHandler } from "@/api/handlers/files/get";
import { loadAnonymizationGazetteerEntries } from "@/api/lib/anonymization-blacklist";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { searchDocumentMask } from "@/api/lib/files/document-mask-search";
import { fileFieldQuery } from "@/api/lib/files/live-version-field";
import { readPdfPages } from "@/api/lib/files/pdf-text-lines";
import { readUntrustedFile } from "@/api/lib/files/read-untrusted-file";
import { LIMITS } from "@/api/lib/limits";

const unavailable = (cause?: unknown) =>
  new HandlerError({
    status: 502,
    code: "upstream_unavailable",
    message: "The complete document masking policy could not be verified",
    cause,
  });

const busy = (retryAfterMs: number) =>
  new HandlerError({
    status: 503,
    code: "upstream_unavailable",
    message: "Document masking is temporarily busy",
    retryable: true,
    retryAfterMs,
  });

/** A client error: the same search runs into the same limit again. */
const overLimit = () =>
  new HandlerError({
    status: 422,
    code: "document_mask_over_limit",
    message:
      "The document is too long to search for all terms the organization lists",
    hint: "Remove listed terms or spellings the organization no longer needs, or split the document, then open it again",
  });

type ReadDocumentMaskOptions = Parameters<typeof printPdfHandler>[0] & {
  /** Aborting stops the search, so a closed document frees its slot. */
  signal: AbortSignal;
  searchTimeoutMs?: number | undefined;
};

export const readDocumentMask = async ({
  signal,
  searchTimeoutMs,
  ...input
}: ReadDocumentMaskOptions) => {
  const { scopedDb, organizationId, workspaceId, fieldId } = input;
  const field = (await fileFieldQuery(scopedDb, fieldId, workspaceId)).at(0);
  if (field?.content.type !== "file" || field.content.encrypted) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Document unavailable",
      }),
    );
  }
  const terms = await loadAnonymizationGazetteerEntries({
    scopedDb,
    organizationId,
    scope: { type: "organization" },
  });
  if (terms.length === 0) {
    return Result.ok({ matches: [], textSha256: null });
  }
  // The client supplies only the field identity. Match the same authorized
  // rendition the exporter reads, never a caller-provided string.
  const response = await printPdfHandler(input);
  if (!(response instanceof Response) || !response.ok) {
    return Result.err(unavailable());
  }
  const bytes = await readBodyWithIdleDeadline(response, {
    idleMs: LIMITS.extractionTimeoutMs,
    maxBytes: LIMITS.documentProcessingInlineMaxBytes,
  });
  const extracted = await readUntrustedFile({
    bytes,
    mimeType: PDF_MIME_TYPE,
    fileName: "document.pdf",
    kind: "document-mask",
    read: async (file, worker) =>
      await readPdfPages(
        new Uint8Array(file.bytes),
        LIMITS.extractionTimeoutMs,
        worker,
      ),
  });
  if (extracted.status === "deferred") {
    return Result.err(busy(extracted.retryAfterMs));
  }
  if (
    extracted.status === "failed" ||
    extracted.value.some((page) => page.lacksFilledInText)
  ) {
    return Result.err(unavailable());
  }
  const text = extracted.value.map((page) => page.lines.join("\n")).join("\n");
  if (text.length > LIMITS.extractedContentMaxChars) {
    return Result.err(unavailable());
  }
  const search = await searchDocumentMask({
    text,
    terms,
    signal,
    timeoutMs: searchTimeoutMs,
  });
  switch (search.status) {
    case "deferred":
      return Result.err(busy(search.retryAfterMs));
    case "over-limit":
      return Result.err(overLimit());
    case "failed":
      return Result.err(unavailable(search.cause));
    case "searched":
      break;
    default:
      search satisfies never;
      return panic("Unhandled document mask search");
  }
  const current = (await fileFieldQuery(scopedDb, fieldId, workspaceId)).at(0);
  if (
    current?.content.type !== "file" ||
    current.content.id !== field.content.id ||
    current.content.pdfFileId !== field.content.pdfFileId
  ) {
    return Result.err(unavailable());
  }
  return Result.ok({ matches: search.matches, textSha256: sha256Hex(text) });
};

export const documentMaskEndpoint = createSafeHandler(
  {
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
    request,
    scopedDb,
    session,
    workspaceId,
    recordAuditEvent,
  }) {
    const policy = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readDocumentMask({
            fieldId,
            organizationId: session.activeOrganizationId,
            workspaceId,
            scopedDb,
            recordAuditEvent,
            signal: request.signal,
          }),
      ),
    );
    return Result.ok(yield* policy);
  },
);
