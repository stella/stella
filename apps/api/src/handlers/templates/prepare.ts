import { Result } from "better-result";
import * as v from "valibot";

import type { AIRanOn } from "@stll/api-contract/ai-execution";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { prepareTemplateFromDocument } from "@/api/handlers/templates/prepare-template";
import {
  customerCompletionDeps,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { fileSchema } from "@/api/lib/custom-schema";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { docxParserRefusalHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import { requestTimeoutFor } from "@/api/lib/load/request-time-limits";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { scanTemplateUpload } from "@/api/lib/templates/scan-template-upload";
import {
  SUGGEST_TIMEOUT_MS,
  suggestTemplateFieldsOrEmpty,
  type TemplateFieldsCompletionDeps,
} from "@/api/lib/templates/suggest-template-fields";
import { noMatter } from "@/api/lib/usage/usage-attribution";

const prepareBodySchema = v.object({
  file: fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument }),
});

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "templates.suggest-fields" },
  description:
    "Turn a finished DOCX into a template: the model proposes which literal " +
    "values should become fields, those spans are rewritten as markers, and " +
    "a manifest is embedded. Returns the prepared DOCX as base64 with the " +
    "field count and how many suggestions could not be applied, for review " +
    "before it is stored as a template. Unlike templates.fields.suggest this " +
    "rewrites the document. Consumes AI usage.",
  // Authoring an entire template from a document (AI-marks fields, rewrites the
  // docx), so it needs `template: ["create"]` like `/create`, not bare workspace
  // read; this also keeps a read-only role from spending org AI here.
  permissions: { template: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(SUGGEST_TIMEOUT_MS),
  realtime: noResourceSetUpdates(
    "The prepared document goes back to the caller and nothing is stored until it is uploaded.",
  ),
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: true,
  },
  transport: {
    type: "file-input",
    input: { field: "file", required: true, mediaTypes: [DOCX_MIME_TYPE] },
    alternative: {
      type: "none",
      reason:
        "the model marks fields in the supplied document's own bytes; there is no stored-document equivalent",
    },
  },
  body: prepareBodySchema,
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies HandlerConfig;

/**
 * AI-prepare a template from a finished document: the model proposes which
 * values become fields, those literals are rewritten as `{{markers}}`, and a
 * manifest is embedded. Returns the prepared docx bytes (with the count of
 * suggestions that could not be applied in an `X-Unapplied-Count` header) for
 * the client to review and save as a template.
 */
/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createPrepareTemplate = (
  completionDeps: TemplateFieldsCompletionDeps = customerCompletionDeps,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      modelAdmission,
      session,
      body,
      request,
      safeDb,
      user,
      getOrgAISettings,
    }) {
      const budget = createRequestBudget({
        workMs: SUGGEST_TIMEOUT_MS,
        signal: request.signal,
      });
      const { managedAIResidency, orgAIConfig, orgAIConfigStatus } =
        aiWorkSettings(await getOrgAISettings());

      const organizationId = session.activeOrganizationId;
      const { file } = body;
      if (file.type !== DOCX_MIME_TYPE) {
        return Result.err(
          new HandlerError({
            status: 400,
            code: "document_format_unsupported",
            message: "Invalid file type. Expected a DOCX file.",
          }),
        );
      }

      const aiAnalytics = createTanStackAIAnalyticsCallbacks({
        dataClass: "customer",
        usageMetering: {
          actionType: "chat",
          organizationId,
          safeDb,
          serviceTier: "standard",
          userId: user.id,
          workspaceId: noMatter("organization"),
        },
        feature: "templates.prepare",
        modelTask: "short-text",
        orgAIConfig,
        modelTier: configuredModelAdmission({ modelAdmission }).modelTier,
        properties: { organization_id: organizationId },
        traceId: Bun.randomUUIDv7(),
      });

      const scanned = yield* Result.await(scanTemplateUpload(file));
      yield* budget.remaining();
      // Where the field suggestions were written, when the model answered.
      const suggested: { ranOn: AIRanOn | null } = { ranOn: null };

      const prepared = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await prepareTemplateFromDocument({
              file: scanned,
              // suggestTemplateFieldsOrEmpty degrades a call failure (BYOK
              // misconfiguration, provider outage, timeout) to the documented
              // empty-suggestions fallback — instead of failing the whole
              // prepare request — capturing it first so it isn't silent.
              suggest: async (documentText) => {
                // What reading the document left. Without any, no model is
                // asked, and the document comes back without suggestions.
                const deadlineMs = budget.remaining().unwrapOr(0);
                if (deadlineMs === 0) {
                  return [];
                }
                const outcome = await suggestTemplateFieldsOrEmpty({
                  completion: completionDeps(safeDb),
                  deadlineMs,
                  admission: configuredModelAdmission({ modelAdmission }),
                  documentText,
                  orgAIConfig,
                  orgAIConfigStatus,
                  managedAIResidency,
                  organizationId,
                  aiAnalytics,
                });
                if (outcome.status !== "ok") {
                  return [];
                }
                suggested.ranOn = ranOnOf(outcome.execution);
                return outcome.suggestions;
              },
            }),
          catch: (cause) => {
            const refusal = docxParserRefusalHandlerError(cause);
            if (refusal !== null) {
              return refusal;
            }
            aiAnalytics.captureError(cause);
            if (cause instanceof ActionUnavailableError) {
              return cause;
            }
            return new HandlerError({
              status: 500,
              message: "Failed to prepare template from document",
              cause,
            });
          },
        }),
      );

      // Return the prepared docx as base64 in JSON rather than a binary
      // Response. The client decodes this back to bytes.
      return Result.ok({
        docxBase64: Buffer.from(prepared.file.bytes).toBase64(),
        fieldCount: prepared.fields.length,
        unappliedCount: prepared.unapplied.length,
        // Where the fields were suggested; absent when no model answered.
        ...(suggested.ranOn === null ? {} : { ranOn: suggested.ranOn }),
      });
    },
  );

export default createPrepareTemplate();
