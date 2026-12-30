import { panic, Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { isTemplateData } from "@stll/docx-engine/types";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { captureError, detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { fileSchema } from "@/api/lib/custom-schema";
import type { TemplateSkillAccess } from "@/api/lib/docx/ai-skill-tools";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { fileDeliveryRestTextQuery } from "@/api/lib/file-delivery/delivery";
import { scanErrorForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import {
  createRequestBudget,
  type RequestBudget,
  RequestOutOfTimeError,
} from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observedResponse } from "@/api/lib/observability/server-error-answer";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { callerDownloadSource } from "@/api/lib/s3-presign";
import {
  DOCX_EXT_RE,
  sanitizeFilenamePreservingExtension,
} from "@/api/lib/sanitize-filename";
import {
  deliverTemplateFill,
  type RenderedTemplateFill,
} from "@/api/lib/templates/fill-delivery";
import {
  convertFilledDocument,
  webFillTime,
} from "@/api/lib/templates/fill-request-time";
import { recordTemplateFill } from "@/api/lib/templates/record-use";
import {
  scanTemplateUpload,
  templateUploadRejectionResponse,
} from "@/api/lib/templates/scan-template-upload";
import { containsNull } from "@/api/lib/templates/template-data";
import { fillDiagnosticsOf } from "@/api/lib/templates/template-fill-completion";
import { fillTemplateDocx } from "@/api/lib/templates/template-fill-service";
import { buildTemplateFillAiWiring } from "@/api/lib/templates/template-fill-usage";
import { scanTemplateOutput } from "@/api/lib/templates/validate-template-output";
import { isRecord } from "@/api/lib/type-guards";

const fillBodySchema = v.object({
  file: fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument }),
  values: v.pipe(
    v.string(),
    v.maxLength(1_000_000),
    v.description("Map of field path to value."),
  ),
});

const fillQuerySchema = v.object({
  applyLetterhead: v.exactOptional(v.picklist(["true", "false"])),
  format: v.exactOptional(v.picklist(["docx", "pdf"])),
  ...fileDeliveryRestTextQuery,
});

type FillProps = {
  templateSkills: TemplateSkillAccess;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  body: { file: File; values: string };
  query: { format?: "docx" | "pdf"; applyLetterhead?: "true" | "false" };
  /** The request's time, which the fill's model work and its document share. */
  budget: RequestBudget;
};

const TEMPLATE_FILL_FAILED = failureSink({
  event: "templates.fill_failed",
  expected: [],
});

/** Serialize a handler refusal through the observed raw download boundary. */
const handlerRejectionResponse = (error: HandlerError): Response =>
  observedResponse(
    { sink: TEMPLATE_FILL_FAILED, cause: error },
    JSON.stringify({
      ...(error.code ? { code: error.code } : {}),
      message: error.message,
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.contactUrl ? { contactUrl: error.contactUrl } : {}),
      ...(error.usage
        ? {
            reason: error.usage.reason,
            required: error.usage.required,
            available: error.usage.available,
          }
        : {}),
    }),
    {
      status: error.status,
      headers: { "Content-Type": "application/json" },
    },
  );

export const fillHandler = async ({
  templateSkills,
  safeDb,
  scopedDb,
  organizationId,
  userId,
  body: { file, values: valuesJson },
  query: { format = "docx", applyLetterhead },
  budget,
}: FillProps): Promise<Response | RenderedTemplateFill> => {
  if (file.type !== DOCX_MIME_TYPE) {
    return new Response(
      JSON.stringify({
        error: "Invalid file type. Expected a DOCX file.",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  const parseResult = Result.try((): unknown => JSON.parse(valuesJson));
  if (Result.isError(parseResult)) {
    return new Response(
      JSON.stringify({
        error: "Invalid JSON in 'values' field.",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  const parsed = parseResult.value;
  if (!isRecord(parsed)) {
    return new Response(
      JSON.stringify({
        error: "'values' must be a JSON object (not null or array).",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  const hasNullValue = Object.values(parsed).some(containsNull);
  if (hasNullValue) {
    return new Response(
      JSON.stringify({
        error: "'values' must not contain null values.",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  if (!isTemplateData(parsed)) {
    return new Response(
      JSON.stringify({
        error:
          "'values' must contain only strings, numbers, booleans, " +
          "arrays, nested objects, or rich-text patch values.",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  const scanned = await scanTemplateUpload(file);
  if (Result.isError(scanned)) {
    return templateUploadRejectionResponse(scanned.error);
  }
  const sourceName = sanitizeFilenamePreservingExtension(file.name);

  const { aiFill, ranOn } = buildTemplateFillAiWiring({
    templateSkills,
    organizationId,
    userId,
    safeDb,
    scopedDb,
    feature: "templates.fill",
    modelTime: webFillTime(budget, format),
  });
  const outcome = await budget.read(async () =>
    Result.ok(
      await fillTemplateDocx({
        source: { name: sourceName, fileName: sourceName, file: scanned.value },
        values: parsed,
        applyLetterhead: applyLetterhead !== "false",
        scopedDb,
        organizationId,
        thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
        // A required, user-entered field left absent or empty must never download
        // as an invented value or a raw `{{marker}}`.
        requiredFields: "enforce",
        aiFill,
      }),
    ),
  );
  if (Result.isError(outcome)) {
    return handlerRejectionResponse(outcome.error);
  }
  const result = outcome.value;

  if ("requiredFieldsRejection" in result) {
    return new Response(
      JSON.stringify({
        error: "missing_required_fields",
        missingFields: result.requiredFieldsRejection,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }
  if ("usageRejection" in result) {
    return handlerRejectionResponse(result.usageRejection);
  }
  if ("error" in result) {
    if (result.storedTemplateError) {
      return handlerRejectionResponse(result.storedTemplateError);
    }
    return new Response(JSON.stringify({ error: result.error }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  // The recorded status is the completion decision over every diagnostic: a
  // failed AI draft, an undecided AI condition or an unresolved clause counts
  // against the fill the same way an unmatched placeholder does.
  const diagnostics = fillDiagnosticsOf(result);

  // Best-effort analytics; don't block the download. The template came with
  // the request and is not stored, so the row has no template and no audit
  // event (there is no resource to audit against).
  // loss-ok: the row only counts a fill; the person already has the filled
  // document
  detached(async () => {
    const recorded = await budget.finish(
      async () =>
        await Result.tryPromise({
          try: async () =>
            await scopedDb(
              async (tx) =>
                await recordTemplateFill({
                  tx,
                  templateId: null,
                  organizationId,
                  userId,
                  format,
                  diagnostics,
                }),
            ),
          catch: (error) => error,
        }),
    );
    if (Result.isError(recorded)) {
      captureError(
        recorded.error,
        handlerErrorContext("templates.fillHandler", {
          operation: "template_fill_analytics",
          organizationId,
          userId,
        }),
      );
    }
  }, "template-fill.record-analytics");

  // PDF conversion via Gotenberg
  if (format === "pdf") {
    const scannedOutput = await scanTemplateOutput({
      buffer: new Uint8Array(result.file.bytes),
      fileName: sourceName,
    });
    if (Result.isError(scannedOutput)) {
      return handlerRejectionResponse(
        scanErrorForHandler(
          scannedOutput.error,
          "Retry the template PDF export.",
        ),
      );
    }
    if (scannedOutput.value === null) {
      return new Response(
        JSON.stringify({ error: "Template output invalid" }),
        {
          status: 422,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    const pdfResult = await convertFilledDocument(budget, scannedOutput.value);
    if (Result.isError(pdfResult)) {
      if (pdfResult.error instanceof RequestOutOfTimeError) {
        return handlerRejectionResponse(pdfResult.error);
      }
      return observedResponse(
        { sink: TEMPLATE_FILL_FAILED, cause: pdfResult.error },
        JSON.stringify({ error: "PDF conversion failed" }),
        { status: 502, headers: { "Content-Type": "application/json" } },
      );
    }

    const pdfName = DOCX_EXT_RE.test(sourceName)
      ? sourceName.replace(DOCX_EXT_RE, ".pdf")
      : `${sourceName}.pdf`;
    return {
      body: new Uint8Array(pdfResult.value.buffer),
      contentType: PDF_MIME_TYPE,
      diagnostics,
      fileName: sanitizeFilenamePreservingExtension(`filled-${pdfName}`),
      ranOn: ranOn(),
    };
  }

  return {
    body: new Uint8Array(result.file.bytes),
    contentType: DOCX_MIME_TYPE,
    diagnostics,
    fileName: sanitizeFilenamePreservingExtension(`filled-${sourceName}`),
    ranOn: ranOn(),
  };
};

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason: "Delivers the rendered template uploaded in this request.",
  },
  description:
    "Fill a template with values. 'values' maps each field path to its " +
    'value, e.g. {"tenant.name": "ACME Sp. z o.o.", "signing_date": ' +
    '"2026-06-08"}. Registry lookups, composite fields, formula fields, ' +
    "and AI-fillable fields are resolved automatically; AI-fillable fields " +
    "are drafted when you omit them. Returns an expiring download for DOCX or PDF, plus fill diagnostics.",
  permissions: { template: ["use"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  realtime: noResourceSetUpdates(
    "The filled document goes back to the caller and the uploaded template is not stored.",
  ),
  access: "write",
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
  mcp: { type: "tool", name: "fill_template" },
  transport: {
    type: "file-input",
    input: { field: "file", required: true, mediaTypes: [DOCX_MIME_TYPE] },
    alternative: {
      type: "partial",
      via: ["templates.fills.create"],
      limitation:
        "the template must already be stored, and the filled document is saved into a matter",
    },
  },
  body: fillBodySchema,
  query: fillQuerySchema,
} satisfies HandlerConfig;

function assertFillRefusal(
  response: Response,
): asserts response is Response & { readonly ok: false } {
  if (response.status < 400) {
    panic("A template fill must return the rendered document on success");
  }
}

const fillTemplateHandler = createSafeRootHandler(
  config,
  async function* ({
    templateSkills,
    safeDb,
    scopedDb,
    session,
    user,
    body,
    query,
    request,
  }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    const result = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await fillHandler({
            templateSkills,
            safeDb,
            scopedDb,
            organizationId: session.activeOrganizationId,
            userId: user.id,
            body,
            query,
            budget,
          }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Internal server error",
            cause,
          }),
      }),
    );
    if (result instanceof Response) {
      assertFillRefusal(result);
    }
    return Result.ok(
      result instanceof Response
        ? result
        : yield* Result.await(
            budget.store(
              async () =>
                await deliverTemplateFill({
                  filled: result,
                  organizationId: session.activeOrganizationId,
                  readSessionAuthority: ownerSyntheticSessionAuthorityReader,
                  scopedDb,
                  signal: budget.signal,
                  source: callerDownloadSource(session),
                  userId: user.id,
                  includeText: query.includeText,
                  textCursor: query.textCursor,
                }),
            ),
          ),
    );
  },
);

export default fillTemplateHandler;
