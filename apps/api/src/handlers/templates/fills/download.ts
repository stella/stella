import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { clauseBodySchema } from "@/api/lib/clauses/body-schema";
import { jsonObjectSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { fileDeliveryRestTextQuery } from "@/api/lib/file-delivery/delivery";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { callerDownloadSource } from "@/api/lib/s3-presign";
import { fillByIdLogic } from "@/api/lib/templates/fill-by-id-logic";
import { deliverTemplateFill } from "@/api/lib/templates/fill-delivery";
import { webFillSignal } from "@/api/lib/templates/template-fill-usage";

const fillByIdBodySchema = v.object({
  values: jsonObjectSchema,
  applyLetterhead: v.exactOptional(v.boolean()),
  clauseOverrides: v.exactOptional(
    v.pipe(v.record(v.string(), clauseBodySchema), v.maxEntries(200)),
  ),
});

const fillByIdQuerySchema = v.object({
  format: v.exactOptional(v.picklist(["docx", "pdf"])),
  ...fileDeliveryRestTextQuery,
});

const fillByIdParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  description:
    "Fill a stored template and return an expiring download for the finished DOCX (the " +
    "default) or PDF, plus fill diagnostics. values maps each field path to its value; " +
    "clauseOverrides replaces a clause slot's body for this fill only. " +
    "Registry lookups, formulas, composite fields, AI-drafted fields, and " +
    "conditional sections resolve server-side. Use " +
    "templates.fills.create to save the same fill into a matter instead " +
    "of downloading it, and templates.fills.preview to see the text without " +
    "producing a file.",
  permissions: { template: ["use"] },
  access: "read",
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
  mcp: { type: "covered", by: "fill_template", readClass: "tenant" },
  params: fillByIdParamsSchema,
  body: fillByIdBodySchema,
  query: fillByIdQuerySchema,
} satisfies HandlerConfig;

const fillTemplateById = createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    scopedDb,
    session,
    user,
    params,
    body,
    query,
    recordAuditEvent,
    request,
  }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    const filled = yield* yield* fillByIdLogic({
      safeDb,
      scopedDb,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      templateId: params.templateId,
      body,
      query,
      recordAuditEvent,
      operationSignal: webFillSignal(budget),
    });
    const delivered = yield* Result.await(
      budget.store(
        async () =>
          await deliverTemplateFill({
            filled,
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
    );
    return Result.ok(delivered);
  },
);

export default fillTemplateById;
