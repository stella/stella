import { Result } from "better-result";
import * as v from "valibot";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { buildTemplateCheckFindings } from "@/api/handlers/templates/check-template";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { deriveManifest } from "@/api/lib/docx/derived-manifest";
import { inspectTemplateDocument } from "@/api/lib/docx/render-template-preview";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createRequestBudget,
  type RequestBudget,
} from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { listTemplateClausesHandler } from "@/api/lib/template-clause-links";
import {
  readStoredTemplateFile,
  STORED_TEMPLATE_FILE_COLUMNS,
} from "@/api/lib/templates/stored-template-file";

const checkTemplateParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

type CheckTemplateProps = {
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  budget: RequestBudget;
};

const checkTemplateHandler = async function* ({
  safeDb,
  scopedDb,
  organizationId,
  templateId,
  budget,
}: CheckTemplateProps) {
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
  const { discovered, clauseSlots, paragraphs } = await inspectTemplateDocument(
    file,
    {
      signal: budget.signal,
      deadlineAtMs: performance.now() + remainingMs,
    },
  );
  const manifest = deriveManifest(discovered);

  const linksResult = yield* Result.await(
    budget.read(
      async () =>
        await Result.tryPromise({
          try: async () =>
            await listTemplateClausesHandler({
              scopedDb,
              organizationId,
              templateId,
            }),
          catch: (cause) =>
            new HandlerError({
              status: 500,
              message: "Failed to load linked clauses",
              cause,
            }),
        }),
    ),
  );

  // Ownership was already verified above; a 404 here means the template was
  // deleted mid-request, so report it as such.
  if (!("links" in linksResult)) {
    return Result.err(
      new HandlerError({ status: 404, message: "Template not found" }),
    );
  }

  const findings = buildTemplateCheckFindings({
    discovered,
    manifest,
    clauseSlots,
    clauseLinks: linksResult.links,
    paragraphs: paragraphs.map((p) => p.text),
  });

  return Result.ok({ findings });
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
    "Run the authoring checks over one stored template and return their " +
    "findings: broken marker structure and invalid markers, markers with no " +
    "manifest field and manifest fields with no marker, clause slots with no " +
    "linked clause and links with no slot, fields missing a label or input " +
    "type, selects with no options, and formulas or conditions referring to " +
    "unknown paths. Read-only: it reports, it never repairs.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  access: "read",
  params: checkTemplateParamsSchema,
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
} satisfies HandlerConfig;

const checkTemplate = createSafeRootHandler(
  config,
  async function* ({ request, safeDb, scopedDb, session, params }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    return yield* checkTemplateHandler({
      safeDb,
      scopedDb,
      organizationId: session.activeOrganizationId,
      templateId: params.templateId,
      budget,
    });
  },
);

export default checkTemplate;
