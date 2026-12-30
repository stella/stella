import { Result } from "better-result";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
/**
 * `templates.fills.download`'s fill logic, factored out of the endpoint module
 * (`handlers/templates/fills/download.ts`) so that module can keep to one default
 * `{ config, handler }` export while this generator stays directly testable.
 */
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import type { ClauseBody } from "@/api/lib/clauses/types";
import type { TemplateSkillAccess } from "@/api/lib/docx/ai-skill-tools";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanErrorForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import {
  type RequestBudget,
  RequestOutOfTimeError,
} from "@/api/lib/load/request-budget";
import {
  DOCX_EXT_RE,
  sanitizeFilenamePreservingExtension,
} from "@/api/lib/sanitize-filename";
import type { RenderedTemplateFill } from "@/api/lib/templates/fill-delivery";
import {
  convertFilledDocument,
  webFillTime,
} from "@/api/lib/templates/fill-request-time";
import {
  freshLibraryUseOperationKey,
  recordLibraryUses,
} from "@/api/lib/templates/library-usage/record";
import { recordTemplateFill } from "@/api/lib/templates/record-use";
import { containsNull } from "@/api/lib/templates/template-data";
import { fillDiagnosticsOf } from "@/api/lib/templates/template-fill-completion";
import {
  fillTemplateDocx,
  loadStoredTemplateSource,
} from "@/api/lib/templates/template-fill-service";
import { buildTemplateFillAiWiring } from "@/api/lib/templates/template-fill-usage";
import { scanTemplateOutput } from "@/api/lib/templates/validate-template-output";

export type FillByIdLogicProps = {
  templateSkills: TemplateSkillAccess;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  templateId: SafeId<"template">;
  body: {
    applyLetterhead?: boolean;
    values: Record<string, unknown>;
    clauseOverrides?: Record<string, ClauseBody>;
  };
  query: { format?: "docx" | "pdf" };
  recordAuditEvent: AuditRecorder;
  /** The request's time, which the fill's model work and its document share. */
  budget: RequestBudget;
};

/** `templates.fills.download`'s fill logic: the shared fill pipeline plus this
 *  route's download shaping (PDF conversion, diagnostics) and its
 *  use/fill/audit bookkeeping, written in one transaction.
 *
 * @yields safeDb/scopedDb errors and stored-template load failures (404, a
 * 422 scan rejection, a 503 scanner outage) out to the parent safe-handler. */
export const fillByIdLogic = async function* ({
  templateSkills,
  safeDb,
  scopedDb,
  organizationId,
  userId,
  templateId,
  body: { values, clauseOverrides, applyLetterhead },
  query: { format = "docx" },
  recordAuditEvent,
  budget,
}: FillByIdLogicProps) {
  if (Object.values(values).some(containsNull)) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "'values' must not contain null values.",
      }),
    );
  }

  const source = yield* Result.await(
    loadStoredTemplateSource({ templateId, organizationId, scopedDb }),
  );

  const { aiFill, ranOn } = buildTemplateFillAiWiring({
    templateSkills,
    organizationId,
    userId,
    safeDb,
    scopedDb,
    feature: "templates.fill",
    modelTime: webFillTime(budget, format),
    documentLanguages: source.documentLanguages,
  });
  const result = yield* Result.await(
    budget.read(async () =>
      Result.ok(
        await fillTemplateDocx({
          source,
          values,
          scopedDb,
          organizationId,
          thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
          clauseOverrides,
          applyLetterhead,
          // A required, user-entered field left absent or empty must never download
          // as an invented value or a raw `{{marker}}`.
          requiredFields: "enforce",
          aiFill,
        }),
      ),
    ),
  );

  if ("requiredFieldsRejection" in result) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `Missing required template values: ${result.requiredFieldsRejection
          .map((field) => field.label ?? field.path)
          .join(", ")}`,
        // The message alone loses each field's input type/options; carry the
        // full rejection so a client can render the right control per field
        // and retry with all of them at once.
        requiredFields: result.requiredFieldsRejection,
      }),
    );
  }
  if ("usageRejection" in result) {
    return Result.err(result.usageRejection);
  }
  if ("error" in result) {
    return Result.err(
      result.storedTemplateError ??
        new HandlerError({ status: 400, message: result.error }),
    );
  }

  // The recorded status is the completion decision over every diagnostic: a
  // failed AI draft, an undecided AI condition or an unresolved clause counts
  // against the fill the same way an unmatched placeholder does.
  const diagnostics = fillDiagnosticsOf(result);

  // The use, the fill row and the download audit are written once the file
  // is ready to send and there is time left to send it: a PDF conversion that
  // fails, or a request out of time, delivered nothing.
  const recordDelivery = async function* <
    Response extends RenderedTemplateFill,
  >(response: Response) {
    yield* Result.await(
      budget.store(
        async () =>
          await Result.tryPromise({
            try: async () =>
              await scopedDb(async (tx) => {
                // A download from the template library: no workspace.
                await recordTemplateFill({
                  tx,
                  templateId,
                  organizationId,
                  userId,
                  format,
                  diagnostics,
                  recordAuditEvent,
                  auditAction: AUDIT_ACTION.DOWNLOAD,
                });
                // A download leaves nothing durable to name it by: each one that
                // reaches this point is its own use.
                await recordLibraryUses({
                  tx,
                  organizationId,
                  userId,
                  uses: [
                    {
                      item: { kind: "template", id: templateId },
                      operationKey: freshLibraryUseOperationKey("download"),
                    },
                  ],
                });
              }),
            catch: (cause) =>
              new HandlerError({
                status: 500,
                message: "Template fill audit failed",
                cause,
              }),
          }),
      ),
    );
    return Result.ok(response);
  };

  const baseName = result.fileName;

  // PDF conversion via Gotenberg
  if (format === "pdf") {
    const scannedOutput = await scanTemplateOutput({
      buffer: new Uint8Array(result.file.bytes),
      fileName: baseName,
    });
    if (Result.isError(scannedOutput)) {
      return Result.err(
        scanErrorForHandler(
          scannedOutput.error,
          "Retry the template PDF export.",
        ),
      );
    }
    if (scannedOutput.value === null) {
      return Result.err(
        new HandlerError({ status: 422, message: "Template output invalid" }),
      );
    }
    const pdfResult = await convertFilledDocument(budget, scannedOutput.value);
    if (Result.isError(pdfResult)) {
      if (pdfResult.error instanceof RequestOutOfTimeError) {
        return Result.err(pdfResult.error);
      }
      return Result.err(
        new HandlerError({
          status: 502,
          code: "internal_error",
          message: "PDF conversion failed",
        }),
      );
    }

    const pdfName = DOCX_EXT_RE.test(baseName)
      ? baseName.replace(DOCX_EXT_RE, ".pdf")
      : `${baseName}.pdf`;
    return yield* recordDelivery({
      body: new Uint8Array(pdfResult.value.buffer),
      contentType: PDF_MIME_TYPE,
      diagnostics,
      fileName: sanitizeFilenamePreservingExtension(`filled-${pdfName}`),
      ranOn: ranOn(),
    } satisfies RenderedTemplateFill);
  }

  return yield* recordDelivery({
    body: new Uint8Array(result.file.bytes),
    contentType: DOCX_MIME_TYPE,
    diagnostics,
    fileName: sanitizeFilenamePreservingExtension(`filled-${baseName}`),
    ranOn: ranOn(),
  } satisfies RenderedTemplateFill);
};
