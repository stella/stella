import { Result } from "better-result";
import * as v from "valibot";

import { styleSetRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { createStoredStyleSet } from "@/api/handlers/style-sets/storage";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { displayNameSchema, fileSchema } from "@/api/lib/custom-schema";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import {
  extractStyleSetFile,
  normalizeStyleSetName,
} from "@/api/lib/style-sets";

const bodySchema = v.object({
  name: displayNameSchema(),
  styleSource: fileSchema({
    maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument,
  }),
});

const config = {
  effect: "write",
  contract: "patch",
  // Storing the package is too long for one transaction.
  idempotency: { type: "replay", commit: "handler" },
  contentDelivery: {
    type: "none",
    reason:
      "Stores a style package and returns its metadata rather than file bytes.",
  },
  description:
    "Create an organization style set from an uploaded DOCX, taking that " +
    "document's styles as the stored package. Any upload whose file name " +
    "ends in .docx is accepted whatever media type it declares. Use " +
    "style-sets.from-editor.create to build one from explicit settings " +
    "instead of a file.",
  permissions: { styleSet: ["create"] },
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
      // accepts any type whose filename ends in `.docx`, which is what a browser
      // upload of a DOCX commonly looks like. Listing DOCX_MIME_TYPE here would
      // tell `describe_capability` that everything else is rejected.
      mediaTypes: [],
    },
    alternative: {
      type: "partial",
      via: ["style-sets.from-editor.create"],
      limitation:
        "builds the style set from explicit settings in the body; styles cannot be extracted from an existing DOCX",
    },
  },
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
    body,
    recordAuditEvent,
    requestReceipt,
  }) {
    const budget = createRequestBudget({
      workMs: REQUEST_WORK_LIMIT_MS,
      signal: request.signal,
    });
    const name = yield* normalizeStyleSetName(body.name);
    const file = yield* Result.await(
      extractStyleSetFile(body.styleSource, name, budget),
    );

    const created = yield* Result.await(
      budget.store(
        async () =>
          await createStoredStyleSet({
            safeDb,
            organizationId: session.activeOrganizationId,
            userId: user.id,
            name,
            file,
            recordAuditEvent,
            requestReceipt,
          }),
      ),
    );
    return Result.ok(created);
  },
  { authorize: authorizeOrganizationReplay },
);
