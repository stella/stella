/**
 * What the store can say about an object whose write was reserved and never
 * settled. Recovery commits or releases the reservation on this answer alone.
 */
import { Result } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";

export type ReservedObjectState =
  | { status: "stored"; contentLength: number; lastModified: Date | null }
  | { status: "missing" }
  /** The store answers a withheld key and an absent one alike. */
  | { status: "undecided" }
  | { status: "unavailable"; cause: unknown };

export type ReservedObjectBytes =
  | { status: "read"; bytes: ArrayBuffer }
  /** It went, or was withheld, after it was inspected. */
  | { status: "undecided" }
  | { status: "unavailable"; cause: unknown };

export type ReservedObjectEvidence = {
  inspect: (objectKey: string) => Promise<ReservedObjectState>;
  read: (
    objectKey: string,
    signal: AbortSignal,
  ) => Promise<ReservedObjectBytes>;
};

// The storage clients load only once a recovery asks for evidence.
export const ownerObjectEvidence: ReservedObjectEvidence = {
  inspect: async (objectKey) => {
    const { headObject } = await import("@/api/lib/s3-presign");
    const { isMissingS3ObjectError } = await import("@/api/lib/s3");
    const head = await headObject(objectKey);
    if (Result.isError(head)) {
      return isMissingS3ObjectError(head.error.cause)
        ? { status: "missing" }
        : { status: "unavailable", cause: head.error };
    }
    return {
      status: "stored",
      contentLength: head.value.contentLength,
      lastModified: head.value.lastModified,
    };
  },
  read: async (objectKey, signal) => {
    const { getS3ObjectWithSignal, isMissingS3ObjectError } =
      await import("@/api/lib/s3");
    const read = await Result.tryPromise({
      try: async () => await getS3ObjectWithSignal(objectKey, signal),
      catch: (cause) => cause,
    });
    if (Result.isOk(read)) {
      return { status: "read", bytes: read.value };
    }
    return isMissingS3ObjectError(read.error)
      ? { status: "undecided" }
      : { status: "unavailable", cause: read.error };
  },
};

const EVIDENCE_READ_TIMEOUT_MS = 30_000;

/** {@link ownerObjectEvidence}, confined to the objects of one workspace. */
export const tenantObjectEvidence = (scope: {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
}): ReservedObjectEvidence => ({
  inspect: async (objectKey) => {
    const {
      isUnexplainedS3Refusal,
      readTenantS3ObjectMetadata,
      S3ObjectMissingError,
    } = await import("@/api/lib/s3-presign");
    const head = await Result.tryPromise({
      try: async () =>
        await readTenantS3ObjectMetadata({
          key: objectKey,
          scope,
          signal: AbortSignal.timeout(EVIDENCE_READ_TIMEOUT_MS),
        }),
      catch: (cause) => cause,
    });
    if (Result.isOk(head)) {
      return { status: "stored", ...head.value };
    }
    if (S3ObjectMissingError.is(head.error)) {
      return { status: "missing" };
    }
    return isUnexplainedS3Refusal(head.error)
      ? { status: "undecided" }
      : { status: "unavailable", cause: head.error };
  },
  read: async (objectKey, signal) => {
    const {
      readTenantS3ArrayBuffer,
      S3ObjectMissingError,
      S3ObjectRefusedError,
    } = await import("@/api/lib/s3-presign");
    const read = await Result.tryPromise({
      try: async () =>
        await readTenantS3ArrayBuffer({ key: objectKey, scope, signal }),
      catch: (cause) => cause,
    });
    if (Result.isOk(read)) {
      return { status: "read", bytes: read.value };
    }
    return S3ObjectMissingError.is(read.error) ||
      (S3ObjectRefusedError.is(read.error) &&
        read.error.established === "refused_or_missing")
      ? { status: "undecided" }
      : { status: "unavailable", cause: read.error };
  },
});
