import { Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeDb } from "@/api/db/safe-db-types";
import { templateRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type {
  HandlerConfig,
  SafeHandlerGenerator,
} from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { createTemplateBuffer } from "@/api/lib/docx-authoring/create-template-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanUploadForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import type { HandlerRequestReceipt } from "@/api/lib/idempotency/request-receipts";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import {
  type CreatedTemplate,
  createStoredTemplate,
} from "@/api/lib/templates/create-template";

const createBlankTemplateBodySchema = v.object({
  name: displayNameSchema(),
  categoryId: v.exactOptional(resourceIdSchema("templateCategory")),
});

type CreateBlankTemplateProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  body: {
    name: string;
    categoryId?: SafeId<"templateCategory">;
  };
  recordAuditEvent: AuditRecorder;
  requestReceipt: HandlerRequestReceipt | undefined;
};

const createBlankTemplateHandler = async function* ({
  safeDb,
  organizationId,
  userId,
  body: { name, categoryId },
  recordAuditEvent,
  requestReceipt,
}: CreateBlankTemplateProps): SafeHandlerGenerator<CreatedTemplate> {
  const buffer = yield* Result.await(
    Result.tryPromise({
      try: async () => await createTemplateBuffer({ type: "stella" }),
      catch: (cause) =>
        new HandlerError({
          status: 500,
          message: "Could not create the blank template.",
          cause,
        }),
    }),
  );

  const fileName = sanitizeFilenamePreservingExtension(`${name}.docx`);
  // Server-built bytes are stored like any upload: scanned first.
  const file = yield* Result.await(
    scanUploadForHandler({
      bytes: buffer,
      declaredMimeType: DOCX_MIME_TYPE,
      fileName,
    }),
  );

  return yield* createStoredTemplate({
    safeDb,
    organizationId,
    userId,
    file,
    name,
    fileName,
    categoryId,
    recordAuditEvent,
    style: { kind: "built_in_style" },
    requestReceipt,
  });
};

const config = {
  effect: "write",
  contract: "patch",
  // Storing the file is too long for one transaction.
  idempotency: { type: "replay", commit: "handler" },
  contentDelivery: {
    type: "none",
    reason:
      "Stores a template and returns its metadata rather than file bytes.",
  },
  description:
    "Create an empty template from the stella base DOCX, with a name and an " +
    "optional category. It carries no fields yet: add markers by editing the " +
    "document and storing it with templates.document.update. Use " +
    "templates.create to upload a DOCX that already has {{field}} markers.",
  permissions: { template: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateRealtimeUpdates,
  // Not reachable through create_template (which requires a DOCX).
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  body: createBlankTemplateBodySchema,
} satisfies HandlerConfig;

const createBlankTemplate = createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    session,
    user,
    body,
    recordAuditEvent,
    requestReceipt,
  }) {
    return yield* createBlankTemplateHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      body,
      recordAuditEvent,
      requestReceipt,
    });
  },
  { authorize: authorizeOrganizationReplay },
);

export default createBlankTemplate;
