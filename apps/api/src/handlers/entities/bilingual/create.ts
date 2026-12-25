/**
 * Create a two-column bilingual copy of a DOCX document.
 *
 * Loads the entity's current DOCX, lays prose out as source | target columns
 * and source tables above their target copies (folio's
 * `createBilingualDocx`), and
 * saves the result as a new entity through `createEntityFromBuffer` so it
 * gets the usual scan, indexing, audit and derivative treatment. The right
 * column starts as a copy of the source; translation fills it in later.
 */

import { Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { TimeoutError } from "@stll/concurrency/with-timeout";

import { entityFileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { BILINGUAL_TABLE_LAYOUT } from "@/api/lib/bilingual/contract";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { buildBilingualFileName } from "@/api/lib/document-translation/output";
import {
  documentWriteRefusalHandlerError,
  DocumentWriteRefusedError,
} from "@/api/lib/entities/authorize-document-write";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { loadEntityVersionDocxBuffer } from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { validateDocxBuffer } from "@/api/lib/entity-versions/validate-docx-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createBilingualDocxFromScanned } from "@/api/lib/file-scan/document-parsers";
import { scanFile } from "@/api/lib/file-scan/scan";
import { getScanWarnings } from "@/api/lib/file-scan/warnings";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import {
  createRequestBudget,
  RequestOutOfTimeError,
} from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { withTimeout } from "@/api/lib/with-timeout";

const CONVERSION_TIMEOUT_MS = REQUEST_WORK_LIMIT_MS;
/** What storing the finished document may still take. */

/** IETF-style language tag; doubles as the cloned style suffix in folio. */
const LANGUAGE_TAG_PATTERN = "^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$";

const languageTag = v.pipe(
  v.string(),
  v.minLength(2),
  v.maxLength(16),
  v.regex(new RegExp(LANGUAGE_TAG_PATTERN, "u")),
);

const createBilingualBody = v.object({
  entityId: resourceIdSchema("entity"),
  fieldId: resourceIdSchema("field"),
  sourceLang: languageTag,
  targetLang: languageTag,
  borders: v.optional(v.picklist(["none", "grid"])),
});

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Creates a translated document without returning stored-file bytes.",
  },
  description:
    "Create a two-column bilingual copy of a DOCX document (source text on the left, a copy to translate on the right) as a new document.",
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(CONVERSION_TIMEOUT_MS),
  realtime: entityFileRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  body: createBilingualBody,
} satisfies WorkspaceHandlerConfig;

type BilingualDependencies = {
  createEntityFromBuffer: typeof createEntityFromBuffer;
  getScanWarnings: typeof getScanWarnings;
  loadEntityVersionDocxBuffer: typeof loadEntityVersionDocxBuffer;
  scanFile: typeof scanFile;
};

const DEFAULT_BILINGUAL_DEPENDENCIES: BilingualDependencies = {
  createEntityFromBuffer,
  getScanWarnings,
  loadEntityVersionDocxBuffer,
  scanFile,
};

export const createBilingualEntityHandler = (
  dependencies: BilingualDependencies = DEFAULT_BILINGUAL_DEPENDENCIES,
) =>
  createSafeHandler(
    config,
    async function* ({
      safeDb,
      scopedDb,
      session,
      workspaceId,
      user,
      body,
      recordAuditEvent,
      request,
    }) {
      const budget = createRequestBudget({
        workMs: CONVERSION_TIMEOUT_MS,
        signal: request.signal,
      });
      if (body.sourceLang.toLowerCase() === body.targetLang.toLowerCase()) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Source and target language must differ",
          }),
        );
      }

      const loaded = yield* (
        await dependencies.loadEntityVersionDocxBuffer({
          safeDb,
          organizationId: session.activeOrganizationId,
          workspaceId,
          entityId: body.entityId,
          fileFieldId: body.fieldId,
          // Only the bytes are read; the copy becomes a separate document.
          allowReadOnly: true,
          signal: budget.signal,
        })
      ).mapError(budget.explain);
      const layoutMs = yield* budget.remaining();

      const conversion = await Result.tryPromise({
        try: async () =>
          await withTimeout(
            async () =>
              await createBilingualDocxFromScanned(loaded.scanned, {
                targetStyleSuffix: body.targetLang,
                borders: body.borders ?? "none",
                tableLayout: BILINGUAL_TABLE_LAYOUT,
              }),
            {
              label: "bilingual-docx",
              signal: request.signal,
              timeoutMs: layoutMs,
            },
          ),
        catch: (error: unknown) => error,
      });

      if (conversion.isErr()) {
        yield* budget.remaining();
        // The timer can fire just before the budget's own end.
        if (TimeoutError.is(conversion.error)) {
          return Result.err(new RequestOutOfTimeError());
        }
        captureError(
          conversion.error,
          handlerErrorContext(
            "bilingual.createBilingualEntityHandler.conversion_error",
            { source: "bilingual-document" },
          ),
        );
        return Result.err(
          new HandlerError({
            status: 422,
            message: "The document could not be laid out as a bilingual table",
          }),
        );
      }

      const { buffer, rows, warnings } = conversion.value;
      const fileName = buildBilingualFileName({
        type: "explicit-source",
        sourceFileName: loaded.fileName,
        sourceLang: body.sourceLang,
        targetLang: body.targetLang,
      });

      const validation = await validateDocxBuffer(buffer);
      if (!validation.valid) {
        captureError(
          new Error(validation.error),
          handlerErrorContext("bilingual.createBilingualEntityHandler", {
            source: "bilingual-document",
          }),
        );
        return Result.err(
          new HandlerError({
            status: 422,
            message: "The bilingual document failed validation",
          }),
        );
      }

      const scanResult = await dependencies.scanFile({
        buffer: new Uint8Array(buffer),
        declaredMimeType: DOCX_MIME_TYPE,
        fileName,
      });
      if (Result.isError(scanResult)) {
        captureError(
          scanResult.error,
          handlerErrorContext(
            "bilingual.createBilingualEntityHandler.scanResult_error",
            { source: "bilingual-document" },
          ),
        );
        return Result.err(
          new HandlerError({
            status: 422,
            message: "Bilingual document security scan failed",
          }),
        );
      }
      if (scanResult.value.verdict === "reject") {
        const reasons = scanResult.value.findings.flatMap((finding) =>
          finding.severity === "reject" ? [finding.message] : [],
        );
        return Result.err(
          new HandlerError({
            status: 422,
            message: `Bilingual document rejected: ${reasons.join("; ")}`,
          }),
        );
      }

      const created = await budget.store(
        async () =>
          await dependencies.createEntityFromBuffer({
            authority: CALLER_AUTHORIZED,
            scopedDb,
            organizationId: session.activeOrganizationId,
            workspaceId,
            userId: user.id,
            recordAuditEvent,
            buffer,
            fileName,
            mimeType: DOCX_MIME_TYPE,
            encryption: serverBuiltFileEncryption(),
            scanWarnings:
              dependencies.getScanWarnings(scanResult.value) ?? undefined,
          }),
      );
      if (Result.isError(created)) {
        if (created.error instanceof RequestOutOfTimeError) {
          return Result.err(created.error);
        }
        return Result.err(
          DocumentWriteRefusedError.is(created.error)
            ? documentWriteRefusalHandlerError(created.error)
            : new HandlerError({ status: 400, message: created.error.message }),
        );
      }

      return Result.ok({
        entityId: created.value.entityId,
        fieldId: created.value.fieldId,
        fileName: created.value.fileName,
        rowCount: rows.length,
        warnings,
      });
    },
  );

const createBilingualEntity = createBilingualEntityHandler();

export default createBilingualEntity;
