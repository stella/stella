import { Result, TaggedError } from "better-result";

import {
  decodeSourceRawEnvelope,
  decodeSourceRawEnvelopeObjects,
  encodeSourceRawEnvelope,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { StoredRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import {
  withTimeout,
  type WithTimeoutScheduler,
} from "@stll/concurrency/with-timeout";

import { envBase } from "@/api/env-base";
import {
  type CaseLawPayloadOwner,
  readAdmittedCaseLawPayload,
  readVerifiedCaseLawPayloadBytes,
} from "@/api/lib/case-law/payload-read-admission";
import {
  PayloadBudgetError,
  zstdCompressBound,
  zstdDecompressBytesBounded,
} from "@/api/lib/compression";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { readCorpusTombstones } from "@/api/lib/legal-search/corpus-reads";
import { corpusReadFailureIsPermanent } from "@/api/lib/legal-search/corpus-storage";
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
              const frame = await readVerifiedCaseLawPayloadBytes({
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

const fingerprintStoredEnvelope = async (
  storedEnvelope: string,
  owner: CaseLawPayloadOwner,
): Promise<ReturnType<typeof sourceFingerprint>> => {
  const parts = decodeSourceRawEnvelope(storedEnvelope);
  const references = decodeSourceRawEnvelopeObjects(storedEnvelope);
  const sourceRaw =
    parts === null ? storedEnvelope : encodeSourceRawEnvelope(parts);
  const sourceRawObjects = Object.fromEntries(
    await Promise.all(
      Object.entries(references).map(async ([part, reference]) => {
        const location = parseCorpusLocation(reference.location);
        if (location.type !== "object") {
          return await Promise.reject(
            new StoredRawReadError({
              message: `Stored raw object is not independently readable: ${reference.location}`,
              key: reference.location,
              cause: null,
              permanent: true,
            }),
          );
        }
        const bytes = await readAdmittedCaseLawPayload(
          owner,
          async () =>
            await readS3ObjectBounded({
              bucket: envBase.S3_BUCKET,
              key: location.key,
              maxBytes: LIMITS.corpusPayloadMaxDecompressedBytes,
              signal: AbortSignal.timeout(STORED_RAW_READ_TIMEOUT_MS),
            }),
        );
        return [part, { bytes, contentType: reference.contentType }] as const;
      }),
    ),
  );
  return sourceFingerprint({ sourceRaw, sourceRawObjects });
};

/** Rebuild a fingerprint input from the raw payload and files stored for it. */
export const sourceFingerprintFromStoredRaw = async (
  key: string,
  owner: CaseLawPayloadOwner,
): Promise<ReturnType<typeof sourceFingerprint>> => {
  const payload = await readAdmittedCaseLawPayload(
    owner,
    async () => await readStoredRawFromS3(key),
  );
  if (Result.isError(payload)) {
    throw payload.error;
  }
  if (payload.value === null) {
    throw new StoredRawReadError({
      message: `Stored payload is missing for ${key}`,
      key,
      cause: null,
      permanent: true,
    });
  }
  return await fingerprintStoredEnvelope(
    new TextDecoder().decode(payload.value),
    owner,
  );
};
