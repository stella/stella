import { Result } from "better-result";

import {
  SELLER_LOGO_FORMAT_MIME_TYPE,
  SELLER_LOGO_REFUSAL_CODE,
} from "@stll/api-contract/seller-logo";
import type { SellerLogoFormat } from "@stll/api-contract/seller-logo";
import { readImageHeader } from "@stll/pdf-engine/image-header";

import { envBase } from "@/api/env-base";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { deleteOrganizationFilesWithSignal } from "@/api/lib/files/delete-organization-file";
import { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";
import type { CheckedFileWrite } from "@/api/lib/files/organization-file-usage";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  deleteS3ObjectWithSignal,
  listS3ObjectKeys,
  writeS3ObjectWithRetry,
} from "@/api/lib/s3";
import { readTenantS3ArrayBuffer } from "@/api/lib/s3-presign";

import type { SellerLogo } from "../invoice-pdf/render-helpers";
import type { PreparedSellerLogo } from "./prepare-logo";

export type SellerLogoOwner = {
  organizationId: SafeId<"organization">;
  sellerProfileId: SafeId<"sellerProfile">;
};

const FILE_EXTENSION = {
  png: "png",
} as const satisfies Record<SellerLogoFormat, string>;

/** Where an upload waits, tagged temporary, until it is checked and stored. */
export const sellerLogoUploadKey = ({
  organizationId,
  sellerProfileId,
  uploadId,
}: SellerLogoOwner & { uploadId: SafeId<"sellerLogoUpload"> }) =>
  `${organizationId}/seller-profiles/${sellerProfileId}/logo-uploads/${uploadId}`;

const sellerLogoPrefix = ({
  organizationId,
  sellerProfileId,
}: SellerLogoOwner) =>
  `${organizationId}/seller-profiles/${sellerProfileId}/logo/`;

/**
 * The stored logo's key. The upload id is a UUIDv7 minted when the upload
 * was opened, so keys under one prefix sort by when their uploads began, and
 * storing the same upload twice writes the same object.
 */
export const sellerLogoKey = ({
  format,
  uploadId,
  ...owner
}: SellerLogoOwner & {
  uploadId: SafeId<"sellerLogoUpload">;
  format: SellerLogoFormat;
}) => `${sellerLogoPrefix(owner)}${uploadId}.${FILE_EXTENSION[format]}`;

/** A key that sorts after the logo of every upload opened until now. */
export const sellerLogoKeyCutoff = (owner: SellerLogoOwner) =>
  `${sellerLogoPrefix(owner)}${createSafeId<"sellerLogoUpload">()}`;

type StoreSellerLogoOptions = SellerLogoOwner & {
  key: string;
  logo: PreparedSellerLogo;
};

export const storeSellerLogo = async ({
  organizationId,
  sellerProfileId,
  key,
  logo,
}: StoreSellerLogoOptions) =>
  await writeOrganizationFile({
    organizationId,
    objectKey: key,
    sizeBytes: logo.bytes.byteLength,
    content: logo,
    write: async ({
      content,
      objectKey,
    }: CheckedFileWrite<PreparedSellerLogo>) =>
      await writeS3ObjectWithRetry(
        {
          key: objectKey,
          data: content.bytes,
          contentType: SELLER_LOGO_FORMAT_MIME_TYPE[content.format],
          checksumAlgorithm: "SHA256",
        },
        { type: "seller-logo", sellerProfileId },
      ),
  });

/** A profile keeps at most a handful of logo objects; more is a listing bound. */
const PRUNE_LIST_LIMIT = 50;
const PRUNE_TIMEOUT_MS = 15_000;

const deleteKeys = async (keys: string[], signal: AbortSignal) => {
  if (isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")) {
    return await deleteOrganizationFilesWithSignal(keys, signal);
  }
  for (const key of keys) {
    await deleteS3ObjectWithSignal(key, signal);
  }
  return Result.ok(undefined);
};

const CLEANUP_FAILED = failureSink({
  event: "seller_profiles.logo_cleanup_failed",
  expected: [],
});

const reportCleanupFailure = (cause: unknown) => {
  observeFailure(cause, { sink: CLEANUP_FAILED });
};

type PruneSellerLogosOptions = SellerLogoOwner & {
  /**
   * The key the profile row names, archived or not, read after the listing:
   * a store that commits while the prune runs keeps its object.
   */
  readCurrent: () => Promise<Result<string | null, unknown>>;
  /**
   * Keys that sort after this one belong to uploads opened later than the
   * change being settled, and may still be on their way to the row.
   */
  through: string;
};

/**
 * Deletes the logo objects under a profile that its row does not name and
 * that no later upload may still claim. A failure is reported and left for
 * the next logo change, which lists the same prefix again; the row is
 * already right, so the request that changed it still succeeds.
 */
export const pruneSellerLogos = async ({
  readCurrent,
  through,
  ...owner
}: PruneSellerLogosOptions): Promise<void> => {
  const signal = AbortSignal.timeout(PRUNE_TIMEOUT_MS);
  const pruned = Result.flatten(
    await Result.tryPromise({
      try: async () => {
        const listing = await listS3ObjectKeys({
          bucket: envBase.S3_BUCKET,
          prefix: sellerLogoPrefix(owner),
          maxKeys: PRUNE_LIST_LIMIT,
          signal,
        });
        if (listing.isErr()) {
          return Result.err(listing.error);
        }
        const settled = listing.value.filter((key) => key <= through);
        if (settled.length === 0) {
          return Result.ok(undefined);
        }
        const current = await readCurrent();
        if (current.isErr()) {
          return Result.err(current.error);
        }
        const stale = settled.filter((key) => key !== current.value);
        return stale.length === 0
          ? Result.ok(undefined)
          : await deleteKeys(stale, signal);
      },
      catch: (cause) => cause,
    }),
  );
  if (Result.isError(pruned)) {
    reportCleanupFailure(pruned.error);
  }
};

const LOGO_READ_TIMEOUT_MS = 15_000;

type StoredSellerLogo = {
  logoS3Key: string | null;
  logoFormat: SellerLogoFormat | null;
};

/**
 * The logo a document prints, read back from storage, or null when the
 * profile has none. A stored logo that cannot be read is a refusal naming the
 * issuer's next step; the render's caller decides whether it stands
 * (`UNREADABLE_LOGO`).
 */
export const readSellerLogo = async (
  organizationId: SafeId<"organization">,
  { logoS3Key, logoFormat }: StoredSellerLogo,
): Promise<Result<SellerLogo | null, HandlerError>> => {
  if (logoS3Key === null || logoFormat === null) {
    return Result.ok(null);
  }
  const read = await Result.tryPromise({
    try: async () =>
      await readTenantS3ArrayBuffer({
        key: logoS3Key,
        scope: { organizationId, workspaceId: null },
        signal: AbortSignal.timeout(LOGO_READ_TIMEOUT_MS),
      }),
    catch: (cause) =>
      new HandlerError({
        status: 409,
        code: SELLER_LOGO_REFUSAL_CODE.unreadable,
        message: "The issuer logo could not be read.",
        hint: "Retry the export. If it fails again, upload the logo again or remove it from the issuer profile in the organization settings.",
        cause,
      }),
  });
  if (read.isErr()) {
    return Result.err(read.error);
  }
  const bytes = new Uint8Array(read.value);
  const header = readImageHeader(
    bytes,
    SELLER_LOGO_FORMAT_MIME_TYPE[logoFormat],
  );
  if (header === null || header.width <= 0 || header.height <= 0) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: SELLER_LOGO_REFUSAL_CODE.unreadable,
        message: "The issuer logo could not be read.",
        hint: "The stored logo is damaged: upload the logo again or remove it from the issuer profile in the organization settings.",
      }),
    );
  }
  return Result.ok({
    format: logoFormat,
    bytes,
    widthPx: header.width,
    heightPx: header.height,
  });
};
