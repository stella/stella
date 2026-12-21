import updateLogo from "@/api/handlers/seller-profiles/logo/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import {
  sellerLogoKey,
  sellerLogoUploadKey,
} from "@/api/lib/billing/seller-logo/storage";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSellerLogos } from "@/api/tests/helpers/seller-logo-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateLogo,
  "replacing a logo after a storage refusal preserves the other issuer and records one change across retries",
  async (verify, databaseUrl) => {
    await withSellerLogos(
      databaseUrl,
      async ({
        target,
        other,
        profiles,
        context,
        read,
        userId,
        bucket,
        store,
        organizationId,
      }) => {
        const uploadId = createSafeId<"sellerLogoUpload">();
        const upload = { organizationId, sellerProfileId: target.id, uploadId };
        const key = sellerLogoUploadKey(upload);
        const replacement = sellerLogoKey({ ...upload, format: "png" });
        const mimeType = "image/svg+xml";
        store.put(
          bucket,
          key,
          '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="10"><rect width="40" height="10"/></svg>',
          mimeType,
        );
        const fault = store.failNext({
          method: "HEAD",
          key,
          status: 403,
          code: "AccessDenied",
        });
        const input = () =>
          createTestHandlerContext<Parameters<typeof updateLogo.handler>[0]>({
            ...context("PUT", "owner", { sellerProfileId: target.id }),
            params: { sellerProfileId: target.id },
            body: { uploadId, mimeType },
          });
        const retained = [`${bucket}/${key}`, `${bucket}/${other.logoS3Key}`];
        await verify({
          read,
          before: {
            profiles: new Set(profiles),
            objects: new Set([...retained, `${bucket}/${target.logoS3Key}`]),
            events: [],
          },
          refused: input(),
          refusal: {
            fault,
            code: 500,
            response: {
              message: "Failed to read the logo upload",
            },
          },
          retry: input,
          replay: "same-success",
          success: { logoFormat: "png" },
          after: {
            profiles: new Set([{ ...target, logoS3Key: replacement }, other]),
            objects: new Set([...retained, `${bucket}/${replacement}`]),
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: target.id, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
