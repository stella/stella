import { panic, Result } from "better-result";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import * as v from "valibot";

import {
  SELLER_LOGO_INVALID_CODE,
  SELLER_LOGO_MAX_UPLOAD_BYTES,
  SELLER_LOGO_REFUSAL_CODE,
  SELLER_LOGO_UPLOAD_MIME_TYPES,
} from "@stll/api-contract/seller-logo";
import { classifyFailure } from "@stll/errors";

import { sellerProfiles } from "@/api/db/schema";
import { sellerProfileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { sellerProfileParams } from "@/api/handlers/seller-profiles/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { prepareSellerLogo } from "@/api/lib/billing/seller-logo/prepare-logo";
import {
  pruneSellerLogos,
  sellerLogoKey,
  sellerLogoUploadKey,
  storeSellerLogo,
} from "@/api/lib/billing/seller-logo/storage";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanUploadForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import {
  headObject,
  readTenantS3ArrayBuffer,
  S3ObjectMissingError,
} from "@/api/lib/s3-presign";

import { readSellerLogoKey } from "./current-key";

const bodySchema = v.strictObject({
  uploadId: resourceIdSchema("sellerLogoUpload"),
  mimeType: v.picklist(SELLER_LOGO_UPLOAD_MIME_TYPES),
});

const UPLOAD_READ_TIMEOUT_MS = 30_000;

const UPLOAD_FILE_NAME = {
  "image/svg+xml": "logo.svg",
  "image/png": "logo.png",
  "image/jpeg": "logo.jpg",
} as const satisfies Record<
  (typeof SELLER_LOGO_UPLOAD_MIME_TYPES)[number],
  string
>;

const uploadUnavailable = (message: string, cause?: unknown) =>
  new HandlerError({
    status: 409,
    code: SELLER_LOGO_REFUSAL_CODE.uploadUnavailable,
    message,
    hint: "Open a new logo upload, PUT the file to its URL, then store it again.",
    cause,
  });

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Store an uploaded file as an issuer profile's logo, replacing any logo " +
    "it had. The upload is scanned and stored as a PNG at print " +
    "resolution.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: { type: "capability", reason: "file_transport", consumesServices: true },
  contentDelivery: {
    type: "none",
    reason: "Reads the caller's own upload to store it; returns no file bytes.",
  },
  realtime: sellerProfileRealtimeUpdates,
  params: sellerProfileParams,
  body: bodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "One conditional update of the profile's logo columns, applied only when the stored upload is newer, audited in the same transaction.",
  },
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ body, params, safeDb, session, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const owner = { organizationId, sellerProfileId: params.sellerProfileId };
    const uploadKey = sellerLogoUploadKey({
      ...owner,
      uploadId: body.uploadId,
    });

    const head = await headObject(uploadKey);
    if (Result.isError(head)) {
      return Result.err(
        S3ObjectMissingError.is(head.error)
          ? uploadUnavailable("The logo upload has not arrived.", head.error)
          : classifyFailure(
              new HandlerError({
                status: 500,
                message: "Failed to read the logo upload",
                cause: head.error,
              }),
              "upstream_unavailable",
            ),
      );
    }
    // The presigned PUT fixed the length; this refuses an object written
    // around it rather than reading an unbounded body.
    if (head.value.contentLength > SELLER_LOGO_MAX_UPLOAD_BYTES) {
      return Result.err(
        uploadUnavailable("The logo upload is larger than its slot allows."),
      );
    }
    const bytes = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await readTenantS3ArrayBuffer({
            key: uploadKey,
            scope: { organizationId, workspaceId: null },
            signal: AbortSignal.timeout(UPLOAD_READ_TIMEOUT_MS),
          }),
        catch: (cause) =>
          classifyFailure(
            new HandlerError({
              status: 500,
              message: "Failed to read the logo upload",
              cause,
            }),
            "upstream_unavailable",
          ),
      }),
    );
    const scanned = yield* Result.await(
      scanUploadForHandler({
        bytes,
        ownership: "transfer",
        declaredMimeType: body.mimeType,
        fileName: UPLOAD_FILE_NAME[body.mimeType],
      }),
    );
    const prepared = await prepareSellerLogo(scanned);
    if (prepared.isErr()) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: SELLER_LOGO_INVALID_CODE[prepared.error.reason],
          message: prepared.error.message,
          hint: "Upload an SVG, PNG or JPEG of the logo itself, with any images embedded rather than linked.",
        }),
      );
    }
    const logo = prepared.value;
    const key = sellerLogoKey({
      ...owner,
      uploadId: body.uploadId,
      format: logo.format,
    });
    yield* Result.await(storeSellerLogo({ ...owner, key, logo }));

    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const activeProfile = and(
          eq(sellerProfiles.id, params.sellerProfileId),
          eq(sellerProfiles.organizationId, organizationId),
          isNull(sellerProfiles.archivedAt),
        );
        // Keys sort by when their uploads opened: an upload opened before
        // the one the profile holds does not replace it. The condition is
        // part of the write, so concurrent uploads settle on the latest.
        const stored = await tx
          .update(sellerProfiles)
          .set({
            logoS3Key: key,
            logoFormat: logo.format,
            updatedAt: new Date(),
          })
          .where(
            and(
              activeProfile,
              or(
                isNull(sellerProfiles.logoS3Key),
                lt(sellerProfiles.logoS3Key, key),
              ),
            ),
          )
          .returning({ id: sellerProfiles.id });
        const updated = stored.at(0);
        if (updated !== undefined) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.SELLER_PROFILE,
            resourceId: updated.id,
            workspaceId: null,
            metadata: {
              changedFields: ["logo"],
              logoFormat: logo.format,
              uploadedType: body.mimeType,
            },
          });
          return { type: "stored" } as const;
        }
        const existing = await tx.query.sellerProfiles.findFirst({
          where: {
            id: { eq: params.sellerProfileId },
            organizationId: { eq: organizationId },
            archivedAt: { isNull: true },
          },
          columns: { logoS3Key: true },
        });
        const current = existing?.logoS3Key ?? null;
        if (current === null) {
          return { type: "missing" } as const;
        }
        return current === key
          ? ({ type: "unchanged" } as const)
          : ({ type: "superseded", current } as const);
      }),
    );

    const readCurrent = readSellerLogoKey(safeDb, owner);
    switch (outcome.type) {
      case "stored":
      case "unchanged":
        await pruneSellerLogos({ ...owner, readCurrent, through: key });
        return Result.ok({ logoFormat: logo.format });
      case "superseded":
        // Everything older than the logo the profile holds goes, this one too.
        await pruneSellerLogos({
          ...owner,
          readCurrent,
          through: outcome.current,
        });
        return Result.err(
          new HandlerError({
            status: 409,
            code: "conflict",
            message: "A logo uploaded later already replaced this one.",
            hint: "Read the issuer profile to see its current logo.",
          }),
        );
      case "missing":
        // An archived profile keeps the logo its issued invoices print: the
        // prune reads the row, archived too, and spares the key it names,
        // even when this request replayed an upload that stored it.
        await pruneSellerLogos({ ...owner, readCurrent, through: key });
        return Result.err(
          new HandlerError({
            status: 404,
            code: "seller_profile_not_found",
            message: "Seller profile not found",
          }),
        );
      default:
        outcome satisfies never;
        return panic("Unhandled seller logo outcome");
    }
  },
);
