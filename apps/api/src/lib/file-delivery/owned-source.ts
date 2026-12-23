import { Result, TaggedError } from "better-result";

import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { fileDeliveryUnavailable } from "@/api/lib/file-delivery/delivery";
import { ownedDeliveryFileFromUrl } from "@/api/lib/file-delivery/grant";
import {
  deliveryMatterIds,
  fileDeliveryReaderUnavailable,
  mayOpenDelivery,
} from "@/api/lib/file-delivery/reader-rights";
import type { DeliveryOpener } from "@/api/lib/file-delivery/reader-rights";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import {
  readTenantS3ArrayBuffer,
  readTenantS3ObjectSize,
} from "@/api/lib/s3-presign";
import { brandPersistedFileComparisonUploadId } from "@/api/lib/safe-id-boundaries";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";

export class FileDeliverySourceUnavailable extends TaggedError(
  "FileDeliverySourceUnavailable",
)<{
  message: string;
}> {}

export class FileDeliverySourceTooLarge extends TaggedError(
  "FileDeliverySourceTooLarge",
)<{
  message: string;
}> {}

const unavailable = () =>
  new FileDeliverySourceUnavailable({
    message:
      "The file delivery is expired or unavailable to this account and organization.",
  });

type ReadOwnedFileDeliveryOptions = {
  url: string;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  accessibleWorkspaceIds: ReadonlySet<string>;
  opener: Extract<DeliveryOpener, { type: "request" }>;
  safeDb: SafeDb;
  signal: AbortSignal;
  now?: () => number;
  maxBytes?: number;
};

/** Recover signed file identity under current access before reading storage. */
export const readOwnedFileDelivery = async ({
  url,
  organizationId,
  userId,
  accessibleWorkspaceIds,
  opener,
  safeDb,
  signal,
  now = () => Temporal.Now.instant().epochMilliseconds,
  maxBytes = FILE_SIZE_LIMIT_BYTES.document,
}: ReadOwnedFileDeliveryOptions) =>
  Result.gen(async function* () {
    const issuedAt = now();
    // A store outage stays its own retryable failure, not a dead link.
    const file = yield* Result.await(
      ownedDeliveryFileFromUrl(url, { organizationId, userId }, issuedAt).then(
        (read) => read.mapError(fileDeliveryUnavailable),
      ),
    );
    if (
      file === null ||
      deliveryMatterIds(file.source).some(
        (id) => !accessibleWorkspaceIds.has(id),
      )
    ) {
      return Result.err(unavailable());
    }
    const mayOpen = yield* Result.await(
      safeDb(async (tx) => await mayOpenDelivery(tx, file, opener)).then(
        (read) =>
          read.mapError((cause) =>
            fileDeliveryUnavailable(fileDeliveryReaderUnavailable(cause)),
          ),
      ),
    );
    if (!mayOpen) {
      return Result.err(unavailable());
    }
    if (file.sizeBytes === 0) {
      return Result.err(
        new FileDeliverySourceUnavailable({
          message: "The delivered file is empty.",
        }),
      );
    }
    if (file.sizeBytes > maxBytes) {
      return Result.err(
        new FileDeliverySourceTooLarge({
          message: "The delivered file exceeds this operation's size limit.",
        }),
      );
    }

    const { source } = file;
    let key: string;
    let workspaceId: string | null = null;
    if (source.type === "temporary") {
      const uploadId = brandPersistedFileComparisonUploadId(source.uploadId);
      const row = yield* Result.await(
        safeDb((tx) =>
          tx.query.fileComparisonUploads.findFirst({
            columns: { id: true },
            where: {
              id: { eq: uploadId },
              organizationId: { eq: organizationId },
              userId: { eq: userId },
              kind: { in: ["redline", "delivery"] },
              status: { eq: "ready" },
              expiresAt: { gt: new Date(issuedAt) },
              declaredSize: { eq: file.sizeBytes },
              declaredName: { eq: file.fileName },
            },
          }),
        ),
      );
      if (row === undefined) {
        return Result.err(unavailable());
      }
      key = fileComparisonObjectKey({ organizationId, uploadId });
    } else {
      workspaceId = source.workspaceId;
      key = source.key;
    }

    const scope = {
      organizationId,
      workspaceId,
      ...(source.type === "stored" ? { keyspace: source.keyspace } : {}),
    };
    const requestSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(60_000),
    ]);
    const size = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readTenantS3ObjectSize({ key, scope, signal: requestSignal }),
      ),
    );
    if (size !== file.sizeBytes) {
      return Result.err(unavailable());
    }
    const bytes = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readTenantS3ArrayBuffer({ key, scope, signal: requestSignal }),
      ),
    );
    if (
      bytes.byteLength !== file.sizeBytes ||
      sha256Hex(new Uint8Array(bytes)) !== file.sha256
    ) {
      return Result.err(unavailable());
    }
    return Result.ok({
      bytes,
      contentType: file.contentType,
      fileName: sanitizeFilenamePreservingExtension(file.fileName),
    });
  });
