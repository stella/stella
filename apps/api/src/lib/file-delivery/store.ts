import { Result, TaggedError } from "better-result";

import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { fileComparisonUploads } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import {
  deliverFile,
  type FileDelivery,
} from "@/api/lib/file-delivery/delivery";
import type { DeliveryRights } from "@/api/lib/file-delivery/grant";
import { putTemporaryS3Object } from "@/api/lib/s3";
import { presignDownloadUrl } from "@/api/lib/s3-presign";
import type { SignedDownloadSource } from "@/api/lib/s3-presign";
import type { SyntheticSessionAuthorityReader } from "@/api/lib/synthetic-principal/session-authority";
import {
  FILE_COMPARISON_ORGANIZATION_OUTSTANDING_BYTE_LIMIT,
  FILE_COMPARISON_ORGANIZATION_OUTSTANDING_ROW_LIMIT,
  FILE_COMPARISON_OUTSTANDING_BYTE_LIMIT,
  FILE_COMPARISON_OUTSTANDING_ROW_LIMIT,
  FILE_COMPARISON_REDLINE_TTL_SECONDS,
  fileComparisonExpiry,
  fileComparisonObjectKey,
  readOutstandingFileComparisonCapacity,
} from "@/api/lib/uploads/file-comparison/uploads";
import { withTimeout } from "@/api/lib/with-timeout";

/**
 * How long the object write has. It matches the comparison's own budget: the
 * bytes are already in memory, so a write that outlives the comparison that
 * produced them is a stalled store rather than a large document.
 */
const DELIVERY_WRITE_TIMEOUT_MS = 60_000;

/** Where a delivery gave up. Each step has its own message below. */
const TEMPORARY_DELIVERY_FAILURE_STEPS = ["store", "link"] as const;

type TemporaryDeliveryFailureStep =
  (typeof TEMPORARY_DELIVERY_FAILURE_STEPS)[number];

export type TemporaryDeliveryFailure = {
  cause: unknown;
  step: TemporaryDeliveryFailureStep;
};

export type StoreFileDeliveryOptions = {
  bytes: Uint8Array;
  contentType: string;
  fileName: string;
  kind: "redline" | "delivery";
  organizationId: SafeId<"organization">;
  readSessionAuthority: SyntheticSessionAuthorityReader;
  rights: DeliveryRights;
  /** Sets `app.user_id` and `app.organization_id`, which the row's RLS policy pins. */
  scopedDb: ScopedDb;
  signal: AbortSignal;
  source: SignedDownloadSource;
  sourceUrl?: string | undefined;
  sourceWorkspaceId?: SafeId<"workspace"> | undefined;
  userId: SafeId<"user">;
  includeText?: boolean | undefined;
  textCursor?: number | undefined;
  /** The SHA-256 (hex) the producer computed; bytes that differ are refused. */
  expectedSha256?: string | undefined;
};

export type StoreFileDeliveryDependencies = {
  presignDownloadUrl: typeof presignDownloadUrl;
  putObject: typeof putTemporaryS3Object;
};

export const DEFAULT_STORE_FILE_DELIVERY_DEPENDENCIES: StoreFileDeliveryDependencies =
  {
    presignDownloadUrl,
    putObject: putTemporaryS3Object,
  };

type StagedFileDelivery = {
  delivery: FileDelivery;
  /** The owning row, for a caller that must withdraw an unpublished delivery. */
  uploadId: SafeId<"fileComparisonUpload">;
};

export class FileDeliveryCapacityError extends TaggedError(
  "FileDeliveryCapacityError",
)<{ message: string }> {}

export class FileDeliveryDigestMismatchError extends TaggedError(
  "FileDeliveryDigestMismatchError",
)<{ message: string }> {}

/** Record the row before writing bytes so the existing sweep and organization
 * teardown can find an object left behind by a crash. */
export const storeFileDelivery = async (
  {
    bytes,
    contentType,
    fileName,
    kind,
    organizationId,
    readSessionAuthority,
    rights,
    scopedDb,
    signal,
    source,
    sourceUrl,
    sourceWorkspaceId,
    userId,
    includeText,
    textCursor,
    expectedSha256,
  }: StoreFileDeliveryOptions,
  dependencies: StoreFileDeliveryDependencies = DEFAULT_STORE_FILE_DELIVERY_DEPENDENCIES,
): Promise<Result<StagedFileDelivery, TemporaryDeliveryFailure>> => {
  const sha256 = sha256Hex(bytes);
  if (expectedSha256 !== undefined && expectedSha256 !== sha256) {
    return Result.err({
      cause: new FileDeliveryDigestMismatchError({
        message: "The file changed after its digest was taken.",
      }),
      step: "store",
    });
  }
  const id = createSafeId<"fileComparisonUpload">();
  const key = fileComparisonObjectKey({ organizationId, uploadId: id });
  const expiresAt = fileComparisonExpiry(FILE_COMPARISON_REDLINE_TTL_SECONDS);

  const reserved = await Result.tryPromise(
    async () =>
      await scopedDb(async (tx) => {
        if (kind === "delivery") {
          await withAggregateLock({
            aggregate: "fileComparisonCapacity",
            id: { organizationId },
            tx,
          });
          const outstanding = await readOutstandingFileComparisonCapacity(tx);
          if (
            outstanding.userRows >= FILE_COMPARISON_OUTSTANDING_ROW_LIMIT ||
            outstanding.userBytes + bytes.byteLength >
              FILE_COMPARISON_OUTSTANDING_BYTE_LIMIT ||
            outstanding.organizationRows >=
              FILE_COMPARISON_ORGANIZATION_OUTSTANDING_ROW_LIMIT ||
            outstanding.organizationBytes + bytes.byteLength >
              FILE_COMPARISON_ORGANIZATION_OUTSTANDING_BYTE_LIMIT
          ) {
            return Result.err(
              new FileDeliveryCapacityError({
                message:
                  "Temporary file storage is full. Wait for older downloads to expire and retry.",
              }),
            );
          }
        }
        // audit: skip — the producing operation records the caller's action.
        await tx.insert(fileComparisonUploads).values({
          declaredName: fileName,
          declaredSize: bytes.byteLength,
          expiresAt,
          id,
          kind,
          organizationId,
          status: "ready",
          userId,
        });
        return Result.ok();
      }),
  );
  if (Result.isError(reserved)) {
    return Result.err({ cause: reserved.error, step: "store" });
  }
  if (Result.isError(reserved.value)) {
    return Result.err({ cause: reserved.value.error, step: "store" });
  }

  const written = await Result.tryPromise(
    async () =>
      await withTimeout(
        async (operationSignal) =>
          await dependencies.putObject({
            key,
            bytes,
            mimeType: contentType,
            signal: operationSignal,
            // The store verifies the bytes it keeps against this digest.
            digest: {
              sha256Base64: Buffer.from(sha256, "hex").toString("base64"),
            },
          }),
        {
          label: "file-delivery.write",
          signal,
          timeoutMs: DELIVERY_WRITE_TIMEOUT_MS,
        },
      ),
  );
  if (Result.isError(written)) {
    return Result.err({ cause: written.error, step: "store" });
  }

  const downloadUrl = await Result.tryPromise(
    async () =>
      await dependencies.presignDownloadUrl(key, {
        userId,
        expiresIn: FILE_COMPARISON_REDLINE_TTL_SECONDS,
        source,
        readSessionAuthority,
        fileName,
        // The key is organization-level `tmp/`, never workspace storage.
        scope: { organizationId, workspaceId: null },
      }),
  );
  if (Result.isError(downloadUrl)) {
    return Result.err({ cause: downloadUrl.error, step: "link" });
  }

  const delivery = await deliverFile({
    bytes,
    fileName,
    contentType,
    downloadUrl: downloadUrl.value,
    expiresAt: expiresAt.toISOString(),
    ...(sourceUrl === undefined ? {} : { source_url: sourceUrl }),
    includeText,
    textCursor,
    sha256,
    owner: {
      organizationId,
      userId,
      rights,
      source: {
        type: "temporary",
        uploadId: id,
        ...(sourceWorkspaceId === undefined
          ? {}
          : { workspaceId: sourceWorkspaceId }),
      },
    },
  });
  if (Result.isError(delivery)) {
    return Result.err({ cause: delivery.error, step: "link" });
  }
  return Result.ok({ delivery: delivery.value, uploadId: id });
};
