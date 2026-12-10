import { Result } from "better-result";

import {
  decodeSourceRawEnvelope,
  decodeSourceRawEnvelopeObjects,
  encodeSourceRawEnvelope,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { StoredRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";

import { CaseLawPayloadDeniedError } from "@/api/lib/case-law/payload-denied-error";
import {
  PACKED_LOCATION_PREFIX,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import {
  readCorpusAst,
  readCorpusSections,
  readCorpusText,
  readSizedCorpusAst,
} from "@/api/lib/legal-search/corpus-reads";
import { readCorpusBytesAt } from "@/api/lib/legal-search/corpus-storage";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import {
  readStoredRawBytes,
  readStoredRawFromS3,
} from "@/api/lib/legal-search/stored-raw";
import { LIMITS } from "@/api/lib/limits";

/** Payload authority from the row that selected the stored address. */
const payloadOwner: unique symbol = Symbol("case law payload owner");

type CaseLawPayloadGeneration = {
  readonly decisionId: string;
  readonly generation: string;
};

export type CaseLawPayloadOwner = CaseLawPayloadGeneration & {
  readonly [payloadOwner]: "admitted" | "denied";
};

export type CaseLawPayloadRawReader = (
  key: string,
  owner: CaseLawPayloadOwner,
) => Promise<Uint8Array | null>;

type CaseLawPayloadRow = CaseLawPayloadGeneration & {
  readonly redactedAt: Date | string | null;
  readonly textWithdrawnAt: Date | string | null;
};

/** Issue authority from the visibility columns selected beside the address. */
export const caseLawPayloadOwnerFromRow = ({
  decisionId,
  generation,
  redactedAt,
  textWithdrawnAt,
}: CaseLawPayloadRow): CaseLawPayloadOwner => ({
  decisionId,
  generation,
  [payloadOwner]:
    redactedAt === null && textWithdrawnAt === null ? "admitted" : "denied",
});

/**
 * Issue authority for a pointer selected by a text-visibility predicate, or
 * under an existing source ownership fence that proved the exact address.
 */
export const caseLawPayloadOwnerFromSelection = ({
  decisionId,
  generation,
}: CaseLawPayloadGeneration): CaseLawPayloadOwner => ({
  decisionId,
  generation,
  [payloadOwner]: "admitted",
});

type TombstoneOverride = { readTombstones?: CorpusTombstoneReader };

export type AdmittedPayloadReaders = {
  readCorpusBytesAt: typeof readCorpusBytesAt;
  readCorpusAst: (
    key: string,
    options?: Parameters<typeof readCorpusAst>[1] & TombstoneOverride,
  ) => ReturnType<typeof readCorpusAst>;
  readCorpusSections: (
    key: string,
    options?: Parameters<typeof readCorpusSections>[1] & TombstoneOverride,
  ) => ReturnType<typeof readCorpusSections>;
  readCorpusText: (
    key: string,
    options?: Parameters<typeof readCorpusText>[1] & TombstoneOverride,
  ) => ReturnType<typeof readCorpusText>;
  readSizedCorpusAst: typeof readSizedCorpusAst;
  readStoredRawBytes: typeof readStoredRawBytes;
  readStoredRawFromS3: typeof readStoredRawFromS3;
};

const admittedReaders = (): AdmittedPayloadReaders => ({
  readCorpusBytesAt,
  readCorpusAst,
  readCorpusSections,
  readCorpusText,
  readSizedCorpusAst,
  readStoredRawBytes,
  readStoredRawFromS3,
});

/**
 * Check the selected generation before accessing cache or storage. A request
 * that selected its row before redaction committed may finish. Later row
 * resolutions deny that generation, even while physical bytes remain.
 */
export const readAdmittedCaseLawPayload = async <T>(
  owner: CaseLawPayloadOwner,
  read: (readers: AdmittedPayloadReaders) => Promise<T>,
): Promise<T> => {
  if (owner[payloadOwner] !== "admitted") {
    throw new CaseLawPayloadDeniedError({
      message: "The case-law payload generation is unavailable",
      decisionId: owner.decisionId,
    });
  }
  return await read(admittedReaders());
};

export const readAdmittedCaseLawText = async (
  owner: CaseLawPayloadOwner,
  key: string,
  options?: NonNullable<Parameters<typeof readCorpusText>[1]> &
    TombstoneOverride,
) =>
  await readAdmittedCaseLawPayload(
    owner,
    async () => await readCorpusText(key, options),
  );

export const readAdmittedCaseLawSections = async (
  owner: CaseLawPayloadOwner,
  key: string,
  options?: NonNullable<Parameters<typeof readCorpusSections>[1]> &
    TombstoneOverride,
) =>
  await readAdmittedCaseLawPayload(
    owner,
    async () => await readCorpusSections(key, options),
  );

export const readAdmittedCaseLawAst = async (
  owner: CaseLawPayloadOwner,
  key: string,
  options?: NonNullable<Parameters<typeof readCorpusAst>[1]> &
    TombstoneOverride,
) =>
  await readAdmittedCaseLawPayload(
    owner,
    async () => await readCorpusAst(key, options),
  );

export const readAdmittedCaseLawSizedAst = async (
  owner: CaseLawPayloadOwner,
  key: string,
  options?: NonNullable<Parameters<typeof readSizedCorpusAst>[1]> &
    TombstoneOverride,
) =>
  await readAdmittedCaseLawPayload(
    owner,
    async () => await readSizedCorpusAst(key, options),
  );

export const readAdmittedCaseLawStoredRawBytes = async (
  owner: CaseLawPayloadOwner,
  ...args: Parameters<typeof readStoredRawBytes>
) =>
  await readAdmittedCaseLawPayload(
    owner,
    async () => await readStoredRawBytes(...args),
  );

export const caseLawPayloadCacheKey = ({
  decisionId,
  generation,
  location,
}: Pick<CaseLawPayloadOwner, "decisionId" | "generation"> & {
  location: string;
}): string => JSON.stringify([decisionId, generation, location]);

type BindEnvelopeObjectsOptions = {
  owner: CaseLawPayloadOwner;
  envelope: Uint8Array;
  read: StoredRawResultReader;
};

/** The admitted archive grants access only to the standalone objects it names. */
export const bindAdmittedCaseLawEnvelopeObjects = ({
  owner,
  envelope,
  read,
}: BindEnvelopeObjectsOptions): StoredRawResultReader => {
  let locations: Set<string> | undefined;
  return async (key) => {
    const outcome = await Result.tryPromise({
      try: async () => {
        locations ??= new Set(
          Object.values(
            decodeSourceRawEnvelopeObjects(new TextDecoder().decode(envelope)),
          ).map(({ location }) => location),
        );
        if (!locations.has(key) || key.startsWith(PACKED_LOCATION_PREFIX)) {
          throw new CaseLawPayloadDeniedError({
            message: "The object is outside the admitted raw envelope",
            decisionId: owner.decisionId,
          });
        }
        return await readAdmittedCaseLawPayload(
          owner,
          async () => await read(key),
        );
      },
      catch: (cause) =>
        new StoredRawReadError({
          message: "Could not read the case-law envelope object",
          key,
          cause,
          permanent: CaseLawPayloadDeniedError.is(cause),
        }),
    });
    return outcome.andThen((resolved) => resolved);
  };
};

const STORED_RAW_FINGERPRINT_TIMEOUT_MS = 30_000;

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
        const read = await readAdmittedCaseLawPayload(
          owner,
          async ({ readStoredRawFromS3: readObject }) =>
            await readObject(
              location.key,
              LIMITS.corpusPayloadMaxDecompressedBytes,
              AbortSignal.timeout(STORED_RAW_FINGERPRINT_TIMEOUT_MS),
            ),
        );
        if (Result.isError(read)) {
          throw read.error;
        }
        const bytes = read.value;
        if (bytes === null) {
          throw new StoredRawReadError({
            message: "Stored raw envelope object is absent",
            key: location.key,
            cause: null,
            permanent: true,
          });
        }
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
