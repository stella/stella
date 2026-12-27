import { Result } from "better-result";
import * as v from "valibot";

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
import { authorizeOrganizationPermissionReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import type { HandlerRequestReceipt } from "@/api/lib/idempotency/request-receipts";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import { readStyleSetFile } from "@/api/lib/style-sets";
import {
  type CreatedTemplate,
  createStoredTemplate,
} from "@/api/lib/templates/create-template";

const bodySchema = v.object({
  name: displayNameSchema(),
  styleSetId: resourceIdSchema("styleSet"),
  categoryId: v.exactOptional(resourceIdSchema("templateCategory")),
});

type CreateTemplateFromStyleSetOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  body: {
    name: string;
    styleSetId: SafeId<"styleSet">;
    categoryId?: SafeId<"templateCategory">;
  };
  recordAuditEvent: AuditRecorder;
  requestReceipt: HandlerRequestReceipt | undefined;
};

const createTemplateFromStyleSetHandler = async function* ({
  safeDb,
  organizationId,
  userId,
  body,
  recordAuditEvent,
  requestReceipt,
}: CreateTemplateFromStyleSetOptions): SafeHandlerGenerator<CreatedTemplate> {
  const file = yield* Result.await(
    readStyleSetFile({
      safeDb,
      organizationId,
      styleSetId: body.styleSetId,
    }),
  );

  return yield* createStoredTemplate({
    safeDb,
    organizationId,
    userId,
    file,
    name: body.name,
    fileName: sanitizeFilenamePreservingExtension(`${body.name}.docx`),
    categoryId: body.categoryId,
    recordAuditEvent,
    style: { kind: "style_set", id: body.styleSetId },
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
      "Processes template content and returns parsed data or saved-document metadata rather than stored-file bytes.",
  },
  description:
    "Create an empty template whose document is built from one of the " +
    "organization's style sets, so it starts in that house style, with a " +
    "name and an optional category. Like templates.blank.create it carries " +
    "no fields until a document is saved onto it.",
  permissions: { template: ["create"], styleSet: ["use"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateRealtimeUpdates,
  access: "write",
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  body: bodySchema,
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    session,
    user,
    body,
    recordAuditEvent,
    requestReceipt,
  }) {
    return yield* createTemplateFromStyleSetHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      body,
      recordAuditEvent,
      requestReceipt,
    });
  },
  {
    authorize: async (context) =>
      await authorizeOrganizationPermissionReplay(context, config.permissions),
  },
);
