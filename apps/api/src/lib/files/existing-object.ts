import { Result } from "better-result";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";
import {
  hashS3ObjectSha256WithSignal,
  isMissingS3ObjectError,
} from "@/api/lib/s3";
import {
  headObject,
  S3ObjectMissingError,
  type S3PresignError,
} from "@/api/lib/s3-presign";

const STORED_FILE_HASH_TIMEOUT_MS = 60_000;

/** The identity a download answer states for a stored file. */
type StoredFileMetadata = { sha256: string; sizeBytes: number };

type StoredFileHashError =
  Awaited<ReturnType<typeof hashS3ObjectSha256WithSignal>> extends Result<
    unknown,
    infer E
  >
    ? E
    : never;

/**
 * Read metadata after the caller has authorized access to the stored object;
 * null when the object is gone. Every stored-file write records a full-object
 * SHA-256, so the digest comes from the object's head and no body is read. An
 * object written before that has none: it is hashed for this request only and
 * never rewritten.
 */
export const readExistingFileMetadata = async (
  key: string,
  signal: AbortSignal,
): Promise<
  Result<StoredFileMetadata | null, S3PresignError | StoredFileHashError>
> => {
  const head = await headObject(key, signal);
  if (Result.isError(head)) {
    return head.error instanceof S3ObjectMissingError
      ? Result.ok(null)
      : Result.err(head.error);
  }
  const { checksumSHA256, checksumType, contentLength } = head.value;
  if (checksumType === "FULL_OBJECT" && checksumSHA256 !== null) {
    const digest = Buffer.from(checksumSHA256, "base64");
    if (digest.byteLength === 32) {
      return Result.ok({
        sha256: digest.toString("hex"),
        sizeBytes: contentLength,
      });
    }
  }
  logger.warn("stored_file.digest_missing", {
    checksumType: checksumType ?? "none",
  });
  const digest = await hashS3ObjectSha256WithSignal(
    key,
    AbortSignal.any([signal, AbortSignal.timeout(STORED_FILE_HASH_TIMEOUT_MS)]),
  );
  if (Result.isError(digest) && isMissingS3ObjectError(digest.error.cause)) {
    return Result.ok(null);
  }
  return digest.map((sha256) => ({ sha256, sizeBytes: contentLength }));
};

/**
 * The stored file's metadata for a download answer. A storage failure is the
 * retryable 503 every download handler answers with, under `message`.
 */
export const readDownloadFileMetadata = async ({
  key,
  signal,
  message,
}: {
  key: string;
  signal: AbortSignal;
  message: string;
}): Promise<Result<StoredFileMetadata | null, HandlerError>> =>
  Result.mapError(
    await readExistingFileMetadata(key, signal),
    (cause) =>
      new HandlerError({
        status: 503,
        code: "upstream_unavailable",
        message,
        cause,
      }),
  );
