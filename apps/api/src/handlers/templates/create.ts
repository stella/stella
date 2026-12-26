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
import {
  displayNameSchema,
  fileSchema,
  resourceIdSchema,
  withDescription,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import type { HandlerRequestReceipt } from "@/api/lib/idempotency/request-receipts";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import {
  type CreatedTemplate,
  createStoredTemplate,
} from "@/api/lib/templates/create-template";
import { scanTemplateUpload } from "@/api/lib/templates/scan-template-upload";

const createTemplateBodySchema = v.object({
  file: fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument }),
  name: withDescription(displayNameSchema(), "Template display name"),
  categoryId: v.exactOptional(resourceIdSchema("templateCategory")),
});

type CreateTemplateProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  body: {
    file: File;
    name: string;
    categoryId?: SafeId<"templateCategory">;
  };
  recordAuditEvent: AuditRecorder;
  requestReceipt: HandlerRequestReceipt | undefined;
};

const createTemplateHandler = async function* ({
  safeDb,
  organizationId,
  userId,
  body: { file, name, categoryId },
  recordAuditEvent,
  requestReceipt,
}: CreateTemplateProps): SafeHandlerGenerator<CreatedTemplate> {
  if (file.type !== DOCX_MIME_TYPE) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Invalid file type. Expected a DOCX file.",
      }),
    );
  }

  const scanned = yield* Result.await(scanTemplateUpload(file));

  return yield* createStoredTemplate({
    safeDb,
    organizationId,
    userId,
    file: scanned,
    name,
    fileName: sanitizeFilename(file.name),
    categoryId,
    recordAuditEvent,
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
    "Create a document template from a DOCX. Pass file and a name; the " +
    "{{field}} markers in the file become the template's fillable fields. " +
    "Read the marker grammar from the template-markers reference resource " +
    "when unsure. Returns the template id and field count.",
  permissions: { template: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateRealtimeUpdates,
  mcp: { type: "tool", name: "create_template" },
  transport: {
    type: "file-input",
    input: { field: "file", required: true, mediaTypes: [DOCX_MIME_TYPE] },
    alternative: {
      type: "mcp-tool",
      name: "create_template",
      note: "Pass the DOCX base64-encoded in docx_base64 and a name.",
    },
  },
  body: createTemplateBodySchema,
} satisfies HandlerConfig;

const createTemplate = createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    session,
    user,
    body,
    recordAuditEvent,
    requestReceipt,
  }) {
    return yield* createTemplateHandler({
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

export default createTemplate;
