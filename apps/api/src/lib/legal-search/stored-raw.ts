import { Result, TaggedError } from "better-result";

import { StoredRawReadError } from "@stll/case-law-ingestion-core/ingestion-types";
import type { StoredRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  withTimeout,
  type WithTimeoutScheduler,
} from "@stll/concurrency/with-timeout";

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
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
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

/**
 * The production reader of stored raw payloads. `null` only where the store
 * confirmed it holds no such object; any other failure is raised, so a
 * supplement is parked for another attempt rather than stored as if its
 * judgment had no payload.
 */
export const createStoredRawS3Reader =
  (
    readObject: StoredRawObjectReader = readS3ObjectBounded,
    scheduleTimeout?: WithTimeoutScheduler,
    readTombstones = readCorpusTombstones,
  ) =>
  async (
    key: string,
    maxBytes = LIMITS.corpusPayloadMaxDecompressedBytes,
    signal?: AbortSignal,
    s3Policy?: S3CredentialRefreshOptions,
  ): ReturnType<StoredRawResultReader> => {
    const signals = [signal, s3Policy?.signal].filter(
      (candidate) => candidate !== undefined,
    );
    const read = await Result.tryPromise({
      try: async () =>
        await withTimeout(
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
                readTombstones,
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
            timeoutMs: STORED_RAW_READ_TIMEOUT_MS,
            signal: signals.length === 0 ? undefined : AbortSignal.any(signals),
            scheduleTimeout,
          },
        ),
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

const unwrapStoredRawBytes = async (
  read: ReturnType<StoredRawResultReader>,
): Promise<Uint8Array | null> => {
  const result = await read;
  if (Result.isError(result)) {
    throw result.error.cause;
  }
  return result.value;
};

type StoredRawBytesReaderOptions = {
  readObject?: StoredRawObjectReader;
  readTombstones?: CorpusTombstoneReader;
};

export const createStoredRawBytesReader = ({
  readObject,
  readTombstones,
}: StoredRawBytesReaderOptions = {}) => {
  const read = createStoredRawS3Reader(readObject, undefined, readTombstones);
  return async (...args: Parameters<typeof read>) =>
    await unwrapStoredRawBytes(read(...args));
};

export const readStoredRawBytes = createStoredRawBytesReader();
