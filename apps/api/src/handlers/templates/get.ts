import { Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Temporal } from "@stll/time";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { auditedPresignDownload } from "@/api/lib/audited-download";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { DELIVERY_CAPABILITY_SCOPES } from "@/api/lib/file-delivery/capability-scopes";
import { describeFileDelivery } from "@/api/lib/file-delivery/delivery";
import { deliveryRights } from "@/api/lib/file-delivery/grant";
import { fileDeliveryOutputAliases } from "@/api/lib/file-delivery/output-aliases";
import { storedKeyForOrganization } from "@/api/lib/file-key";
import { readDownloadFileMetadata } from "@/api/lib/files/existing-object";
import { callerDownloadSource } from "@/api/lib/s3-presign";

const getTemplateParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

/** Presigned URL validity in seconds (15 min). */
const PRESIGN_EXPIRES_IN = 900;

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: { type: "audited" },
  description:
    "Read one template's record: name, file name, size, manifest, field " +
    "count, tags, languages, whenToUse and whenNotToUse guidance, usage " +
    "counters, and a short-lived presigned URL for its current DOCX. The " +
    "download grant is recorded in the audit trail.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "covered", by: "list_templates" },
  access: "read",
  params: getTemplateParamsSchema,
} satisfies HandlerConfig;

const getTemplate = createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    session,
    params,
    user,
    recordAuditEvent,
    request,
  }) {
    const templateId = params.templateId;
    const organizationId = session.activeOrganizationId;

    const result = yield* Result.await(
      safeDb(async (tx) => {
        const template = await tx.query.templates.findFirst({
          where: {
            id: { eq: templateId },
            organizationId: { eq: organizationId },
          },
          columns: {
            id: true,
            name: true,
            fileName: true,
            s3Key: true,
            sizeBytes: true,
            manifest: true,
            fieldCount: true,
            tags: true,
            languages: true,
            whenToUse: true,
            whenNotToUse: true,
            origin: true,
            createdBy: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        if (!template) {
          return null;
        }
        const s3Key = storedKeyForOrganization(template.s3Key, organizationId);
        if (s3Key === null) {
          return null;
        }

        const signedUrl = await auditedPresignDownload({
          readSessionAuthority: ownerSyntheticSessionAuthorityReader,
          tx,
          recordAuditEvent,
          resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
          resourceId: templateId,
          userId: user.id,
          source: callerDownloadSource(session),
          s3Key,
          expiresInSeconds: PRESIGN_EXPIRES_IN,
          fileName: template.fileName,
          organizationId,
          metadata: { sizeBytes: template.sizeBytes },
        });

        const { s3Key: _s3Key, ...record } = template;
        return { record, signedUrl, s3Key };
      }),
    );

    if (!result) {
      return Result.err(
        new HandlerError({ status: 404, message: "Template not found" }),
      );
    }

    const metadata = yield* Result.await(
      readDownloadFileMetadata({
        key: result.s3Key,
        signal: request.signal,
        message: "Failed to verify the template file.",
      }),
    );
    if (metadata === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Template file not found",
        }),
      );
    }
    const download = yield* Result.await(
      describeFileDelivery({
        ...metadata,
        fileName: result.record.fileName,
        contentType: DOCX_MIME_TYPE,
        downloadUrl: result.signedUrl,
        owner: {
          organizationId,
          userId: user.id,
          rights: deliveryRights(
            config,
            DELIVERY_CAPABILITY_SCOPES["templates.get"],
          ),
          source: {
            type: "stored",
            workspaceId: null,
            requiredWorkspaceIds: [],
            key: result.s3Key,
            keyspace: "tenant",
          },
        },
        expiresAt: Temporal.Now.instant()
          .add({ seconds: PRESIGN_EXPIRES_IN })
          .toString(),
      }),
    );
    return Result.ok({
      ...result.record,
      download,
      ...fileDeliveryOutputAliases.presignedUrl.project(download),
    });
  },
);

export default getTemplate;
