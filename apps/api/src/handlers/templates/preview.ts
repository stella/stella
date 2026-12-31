import { Result } from "better-result";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { renderTemplatePreview } from "@/api/lib/docx/render-template-preview";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createRequestBudget,
  type RequestBudget,
} from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import {
  readStoredTemplateFile,
  STORED_TEMPLATE_FILE_COLUMNS,
} from "@/api/lib/templates/stored-template-file";

const previewTemplateParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

type PreviewTemplateProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  budget: RequestBudget;
};

const previewTemplateHandler = async function* ({
  safeDb,
  organizationId,
  templateId,
  budget,
}: PreviewTemplateProps) {
  const template = yield* Result.await(
    budget.read(
      async () =>
        await safeDb((tx) =>
          tx.query.templates.findFirst({
            where: {
              id: { eq: templateId },
              organizationId: { eq: organizationId },
            },
            columns: { ...STORED_TEMPLATE_FILE_COLUMNS, fileName: true },
          }),
        ),
    ),
  );

  if (!template) {
    return Result.err(
      new HandlerError({ status: 404, message: "Template not found" }),
    );
  }

  const file = yield* Result.await(
    readStoredTemplateFile({
      safeDb,
      organizationId,
      row: template,
      fileName: template.fileName,
      signal: budget.signal,
    }),
  );

  const remainingMs = yield* budget.remaining();
  return Result.ok(
    await renderTemplatePreview(file, {
      signal: budget.signal,
      deadlineAtMs: performance.now() + remainingMs,
    }),
  );
};

const config = {
  effect: "unverified",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Processes template content and returns parsed data or saved-document metadata rather than stored-file bytes.",
  },
  description:
    "Read one stored template as text for display: its paragraphs tagged " +
    "with header, body, or footer origin, the character count, the " +
    "structural marker errors positioned against those paragraphs, and the " +
    "names of its clause slots.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  access: "read",
  params: previewTemplateParamsSchema,
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
} satisfies HandlerConfig;

const previewTemplate = createSafeRootHandler(
  config,
  async function* ({ request, safeDb, session, params }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    return yield* previewTemplateHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      templateId: params.templateId,
      budget,
    });
  },
);

export default previewTemplate;
