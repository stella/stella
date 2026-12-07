import { Result } from "better-result";
import * as v from "valibot";

import {
  SELLER_LOGO_MAX_UPLOAD_BYTES,
  SELLER_LOGO_UPLOAD_MIME_TYPES,
} from "@stll/api-contract/seller-logo";
import { classifyFailure } from "@stll/errors";
import { sha256HexToBase64 } from "@stll/sha256";
import { Temporal } from "@stll/time";

import { sellerProfileParams } from "@/api/handlers/seller-profiles/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { sellerLogoUploadKey } from "@/api/lib/billing/seller-logo/storage";
import { createSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { presignUploadUrl } from "@/api/lib/s3-presign";
import { PRESIGN_URL_EXPIRY_SECONDS } from "@/api/lib/uploads/runtime";

const bodySchema = v.strictObject({
  mimeType: v.picklist(SELLER_LOGO_UPLOAD_MIME_TYPES),
  size: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(SELLER_LOGO_MAX_UPLOAD_BYTES),
  ),
  sha256Hex: v.pipe(v.string(), v.length(64), v.regex(/^[0-9a-f]{64}$/u)),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Open an upload for an issuer profile's logo: an SVG, PNG or JPEG the " +
    "caller then PUTs to the returned URL before storing it as the logo.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: {
    type: "capability",
    reason: "file_transport",
    consumesServices: false,
  },
  realtime: noResourceSetUpdates(
    "Opens an upload slot and changes no profile; storing the logo announces the change.",
  ),
  params: sellerProfileParams,
  body: bodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Reads one issuer profile and signs an upload URL; writes no database row.",
  },
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ body, params, safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const profile = yield* Result.await(
      safeDb(
        async (tx) =>
          await tx.query.sellerProfiles.findFirst({
            where: {
              id: { eq: params.sellerProfileId },
              organizationId: { eq: organizationId },
              archivedAt: { isNull: true },
            },
            columns: { id: true },
          }),
      ),
    );
    if (profile === undefined) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "seller_profile_not_found",
          message: "Seller profile not found",
        }),
      );
    }

    const uploadId = createSafeId<"sellerLogoUpload">();
    const expiresAt = new Date(
      Temporal.Now.instant().epochMilliseconds +
        PRESIGN_URL_EXPIRY_SECONDS * 1000,
    );
    const presign = await presignUploadUrl({
      userId: user.id,
      key: sellerLogoUploadKey({
        organizationId,
        sellerProfileId: profile.id,
        uploadId,
      }),
      expiresIn: PRESIGN_URL_EXPIRY_SECONDS,
      contentType: body.mimeType,
      contentLength: body.size,
      sha256Base64: sha256HexToBase64(body.sha256Hex),
      scope: { organizationId, workspaceId: null },
      tagAsTemporaryUpload: true,
    });
    if (Result.isError(presign)) {
      return Result.err(
        // The signer's own tagged error says what failed.
        classifyFailure(
          new HandlerError({
            status: 500,
            message: "Failed to issue upload URL",
            cause: presign.error,
          }),
          "tagged_failure",
        ),
      );
    }
    return Result.ok({
      uploadId,
      url: presign.value.url,
      headers: presign.value.headers,
      expiresAt: expiresAt.toISOString(),
    });
  },
);
