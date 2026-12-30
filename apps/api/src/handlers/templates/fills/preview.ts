import { Result } from "better-result";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { MemberCallsDeps } from "@/api/lib/ai-execution/member-action";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { jsonObjectSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { fillPreviewLogic } from "@/api/lib/templates/fill-preview-logic";
import { webFillTime } from "@/api/lib/templates/fill-request-time";

const fillPreviewBodySchema = v.object({
  values: jsonObjectSchema,
  applyLetterhead: v.exactOptional(v.boolean()),
});

const fillPreviewParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Processes template content and returns parsed data or saved-document metadata rather than stored-file bytes.",
  },
  description:
    "Run the full fill of a stored template with the given values and return " +
    "text instead of a file: the filled paragraphs, the character count, " +
    "placeholders no value matched, values no marker used, and any " +
    "structural errors. It does the same work as a real fill, AI-drafted " +
    "fields included, so it is not a cheap dry run. values is an object " +
    "mapping each field path to its value. Use templates.fills.download to " +
    "download the document.",
  // Same `use` grant as the REST fill routes: this runs the full stored-template
  // substitution pipeline (rendering filled paragraphs and consuming AI-fill
  // usage), so a read-only role must not reach it.
  permissions: { template: ["use"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
  mcp: { type: "covered", by: "fill_template", readClass: "tenant" },
  params: fillPreviewParamsSchema,
  body: fillPreviewBodySchema,
} satisfies HandlerConfig;

export const createFillTemplatePreview = (
  completionDeps?: (safeDb: SafeDb) => MemberCallsDeps,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      templateSkills,
      safeDb,
      scopedDb,
      session,
      user,
      params,
      body,
      getOrgAISettings,
      request,
    }) {
      const budget = createRequestBudget({
        workMs: REQUEST_WORK_LIMIT_MS,
        signal: request.signal,
      });
      const preview = yield* Result.await(
        fillPreviewLogic({
          templateSkills,
          safeDb,
          scopedDb,
          organizationId: session.activeOrganizationId,
          userId: user.id,
          templateId: params.templateId,
          body,
          getOrgAISettings,
          completionDeps,
          modelTime: webFillTime(budget, "docx"),
        }),
      );
      return Result.ok(preview);
    },
  );

export default createFillTemplatePreview();
