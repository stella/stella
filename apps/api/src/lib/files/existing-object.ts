import { Result } from "better-result";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";
import {
  hashS3ObjectSha256WithSignal,
  isMissingS3ObjectError,
} from "@/api/lib/s3";
import {
  headObject,
  type HeadObjectResult,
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

const MULTIPART_ETAG = /-\d+"?$/u;

/**
 * The hex SHA-256 of the whole object, when its head states one: a
 * `FULL_OBJECT` checksum, or, from a store that omits the checksum type, a
 * plain 32-byte checksum on an object whose validator shows a single-part
 * upload. A composite checksum covers parts, not the bytes, so it is null.
 */
export const fullObjectSha256Hex = ({
  checksumSHA256,
  checksumType,
  etag,
}: Pick<HeadObjectResult, "checksumSHA256" | "checksumType" | "etag">):
  string | null => {
  if (checksumSHA256 === null) {
    return null;
  }
  const singlePart =
    checksumType === "FULL_OBJECT" ||
    (checksumType === undefined &&
      etag !== undefined &&
      !MULTIPART_ETAG.test(etag));
  const digest = Buffer.from(checksumSHA256, "base64");
  // Re-encoding rejects a part-count suffix and any other non-base64 text.
  return singlePart &&
    digest.byteLength === 32 &&
    digest.toString("base64") === checksumSHA256
    ? digest.toString("hex")
    : null;
};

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
  const { checksumType, contentLength } = head.value;
  const stored = fullObjectSha256Hex(head.value);
  if (stored !== null) {
    return Result.ok({ sha256: stored, sizeBytes: contentLength });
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
