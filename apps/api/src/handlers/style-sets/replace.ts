import { Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { styleSets } from "@/api/db/schema";
import { styleSetRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { replaceStoredStyleSet } from "@/api/handlers/style-sets/storage";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { fileSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { extractStyleSetFile } from "@/api/lib/style-sets";

const paramsSchema = v.object({ styleSetId: resourceIdSchema("styleSet") });
const bodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  styleSource: fileSchema({
    maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument,
  }),
});

const config = {
  effect: "write",
  contract: "replace",
  precondition: { type: "updatedAt", field: "expectedUpdatedAt" },
  contentDelivery: {
    type: "none",
    reason:
      "Stores a style package and returns its metadata rather than file bytes.",
  },
  description:
    "Replace one style set's stored package with the styles from an uploaded " +
    "DOCX, keeping its id and name. Any upload whose file name ends in .docx " +
    "is accepted whatever media type it declares. Documents and templates " +
    "already created from the style set are unaffected, because they copied " +
    "its styles at creation time. Pass expectedUpdatedAt from " +
    "style-sets.list so a change made in the meantime is rejected instead " +
    "of overwritten.",
  permissions: { styleSet: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: styleSetRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  transport: {
    type: "file-input",
    input: {
      field: "styleSource",
      required: true,
      // Empty because the handler enforces no media type: `validateStyleSource`
      // accepts any type whose filename ends in `.docx`.
      mediaTypes: [],
    },
    alternative: {
      type: "partial",
      via: ["style-sets.from-editor.update"],
      limitation:
        "replaces the styles from explicit settings in the body; styles cannot be extracted from an existing DOCX",
    },
  },
  params: paramsSchema,
  body: bodySchema,
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({
    request,
    safeDb,
    session,
    user,
    params,
    body,
    recordAuditEvent,
  }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    const existing = yield* Result.await(
      budget.read(
        async () =>
          await safeDb(async (tx) => {
            const [styleSet] = await tx
              .select({ name: styleSets.name })
              .from(styleSets)
              .where(
                and(
                  eq(styleSets.id, params.styleSetId),
                  eq(styleSets.organizationId, session.activeOrganizationId),
                  isNull(styleSets.deletedAt),
                ),
              )
              .limit(1);
            return styleSet;
          }),
      ),
    );
    if (!existing) {
      return Result.err(
        new HandlerError({ status: 404, message: "Style set not found" }),
      );
    }

    const file = yield* Result.await(
      extractStyleSetFile(body.styleSource, existing.name, budget),
    );
    const row = yield* Result.await(
      budget.store(
        async () =>
          await replaceStoredStyleSet({
            safeDb,
            organizationId: session.activeOrganizationId,
            styleSetId: params.styleSetId,
            replacementName: { type: "preserve" },
            file,
            expectedUpdatedAt: body.expectedUpdatedAt,
            editorId: user.id,
            recordAuditEvent,
          }),
      ),
    );
    return Result.ok({ id: row.id, name: row.name, updatedAt: row.updatedAt });
  },
);
