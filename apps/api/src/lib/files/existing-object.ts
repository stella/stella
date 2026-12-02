import { Result } from "better-result";

import {
  hashS3ObjectSha256WithSignal,
  isMissingS3ObjectError,
} from "@/api/lib/s3";
import { headObject, S3ObjectMissingError } from "@/api/lib/s3-presign";

const STORED_FILE_HASH_TIMEOUT_MS = 60_000;

/** Read metadata after the caller has authorized access to the stored object. */
export const readExistingFileMetadata = async (
  key: string,
  signal: AbortSignal,
) => {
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
  const digest = await hashS3ObjectSha256WithSignal(
    key,
    AbortSignal.any([signal, AbortSignal.timeout(STORED_FILE_HASH_TIMEOUT_MS)]),
  );
  if (Result.isError(digest) && isMissingS3ObjectError(digest.error.cause)) {
    return Result.ok(null);
  }
  return digest.map((sha256) => ({ sha256, sizeBytes: contentLength }));
};
