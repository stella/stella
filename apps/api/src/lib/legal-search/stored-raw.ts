import { Result, TaggedError } from "better-result";

import { StoredRawReadError } from "@stll/case-law-ingestion-core/ingestion-types";
import type { StoredRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";
import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";

import { envBase } from "@/api/env-base";
import {
  PayloadBudgetError,
  zstdCompressBound,
  zstdDecompressBytesBounded,
} from "@/api/lib/compression";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { readCorpusTombstones } from "@/api/lib/legal-search/corpus-reads";
import {
  corpusReadFailureIsPermanent,
  readCorpusBytesAt,
} from "@/api/lib/legal-search/corpus-storage";
import {
  tombstonesBeforeDeadline,
  withPayloadDeadline,
} from "@/api/lib/legal-search/payload-deadline";
import {
  combinedPublicReadSignal,
  getPublicReadSignal,
} from "@/api/lib/legal-search/public-read-timeout-context";
import { LIMITS } from "@/api/lib/limits";
import {
  isMissingS3ObjectError,
  readS3ObjectBounded,
  S3ObjectBudgetError,
} from "@/api/lib/s3";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";

/** A stored payload is one document; nothing here should take longer. */
const STORED_RAW_READ_TIMEOUT_MS = 30_000;

export class StoredRawBudgetError extends TaggedError("StoredRawBudgetError")<{
  message: string;
  cause: PayloadBudgetError | S3ObjectBudgetError;
}> {}

type StoredRawObjectReader = (
  options: Parameters<typeof readS3ObjectBounded>[0],
) => Promise<Uint8Array | null>;

/** How a maintenance pass reads: its credentials, and a deadline of its own. */
type StoredRawReadPolicy = Pick<S3CredentialRefreshOptions, "mode"> & {
  signal?: AbortSignal | undefined;
  /** Can only shorten the reader's own deadline. */
  timeoutMs?: number;
};

/**
 * The production reader of stored raw payloads. `null` only where the store
 * confirmed it holds no such object; any other failure is raised, so a
 * supplement is parked for another attempt rather than stored as if its
 * judgment had no payload.
 */
export const createStoredRawS3Reader =
  (
    readObject: StoredRawObjectReader = readS3ObjectBounded,
    scheduleTimeout?: ScheduleTimeout,
    readTombstones = readCorpusTombstones,
  ) =>
  async (
    key: string,
    maxBytes = LIMITS.corpusPayloadMaxDecompressedBytes,
    signal?: AbortSignal,
    s3Policy?: StoredRawReadPolicy,
  ): ReturnType<StoredRawResultReader> => {
    // A public read waits no longer than its own scope.
    const readSignal = combinedPublicReadSignal(
      signal,
      s3Policy?.signal,
      getPublicReadSignal(),
    );
    const read = await Result.tryPromise({
      try: async () => {
        const answered = await tombstonesBeforeDeadline({
          readTombstones,
          storedKey: key,
          signal: readSignal,
        });
        return await withPayloadDeadline(
          async (deadline) => {
            const location = parseCorpusLocation(key);
            const policy =
              s3Policy === undefined
                ? {}
                : { s3Policy: { mode: s3Policy.mode, signal: deadline } };
            if (location.type === "packed") {
              const frame = await readCorpusBytesAt({
                location,
                maxBytes: zstdCompressBound(maxBytes),
                readTombstones: answered,
                signal: deadline,
                ...policy,
              });
              const decoded = await zstdDecompressBytesBounded(frame, maxBytes);
              return new Uint8Array(
                decoded.buffer,
                decoded.byteOffset,
                decoded.byteLength,
              );
            }
            return await readObject({
              bucket: envBase.S3_BUCKET,
              key: location.key,
              maxBytes,
              signal: deadline,
              ...policy,
            });
          },
          {
            label: "Stored raw read",
            timeoutMs: Math.min(
              s3Policy?.timeoutMs ?? STORED_RAW_READ_TIMEOUT_MS,
              STORED_RAW_READ_TIMEOUT_MS,
            ),
            signal: readSignal,
            scheduleTimeout,
          },
        );
      },
      catch: (cause) => cause,
    });
    if (Result.isOk(read)) {
      return Result.ok(read.value);
    }
    if (isMissingS3ObjectError(read.error)) {
      return Result.ok(null);
    }
    const cause = read.error;
    const budget =
      cause instanceof S3ObjectBudgetError || PayloadBudgetError.is(cause);
    return Result.err(
      new StoredRawReadError({
        message: `Stored payload read failed for ${key}`,
        key,
        cause: budget
          ? new StoredRawBudgetError({ message: cause.message, cause })
          : cause,
        permanent: budget || corpusReadFailureIsPermanent(cause),
      }),
    );
  };

export const readStoredRawFromS3 = createStoredRawS3Reader();
