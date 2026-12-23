import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { DELIVERY_CAPABILITY_SCOPES } from "@/api/lib/file-delivery/capability-scopes";
import { deliveryRights } from "@/api/lib/file-delivery/grant";
import { callerDownloadSource } from "@/api/lib/s3-presign";

import { getTemplateVersionHandler } from "../versions";

const getTemplateVersionParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
  versionId: resourceIdSchema("templateVersion"),
});

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: { type: "audited" },
  description:
    "Read one stored template version: its number, field count, creation " +
    "time, and a short-lived presigned URL to download that version's DOCX. " +
    "The download grant is recorded in the audit trail.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  access: "read",
  params: getTemplateVersionParamsSchema,
} satisfies HandlerConfig;

const getTemplateVersion = createSafeRootHandler(
  config,
  async function* ({
    scopedDb,
    session,
    params,
    user,
    recordAuditEvent,
    request,
  }) {
    const result = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await getTemplateVersionHandler({
            signal: request.signal,
            rights: deliveryRights(
              config,
              DELIVERY_CAPABILITY_SCOPES["templates.versions.get"],
            ),
            scopedDb,
            userId: user.id,
            source: callerDownloadSource(session),
            organizationId: session.activeOrganizationId,
            templateId: params.templateId,
            versionId: params.versionId,
            recordAuditEvent,
          }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Internal server error",
            cause,
          }),
      }),
    );
    // A storage failure is the retryable 503 every download answers with.
    return HandlerError.is(result) ? Result.err(result) : Result.ok(result);
  },
);

export default getTemplateVersion;
