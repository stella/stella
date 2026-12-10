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
import { PACKED_LOCATION_PREFIX } from "@/api/lib/legal-search/corpus-location";
import {
  readCorpusAst,
  readCorpusSections,
  readCorpusText,
  readSizedCorpusAst,
} from "@/api/lib/legal-search/corpus-reads";
import { readCorpusBytesAt } from "@/api/lib/legal-search/corpus-storage";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { readStoredRawFromS3 } from "@/api/lib/legal-search/stored-raw";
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
  readStoredRawFromS3: typeof readStoredRawFromS3;
};

const admittedReaders = (): AdmittedPayloadReaders => ({
  readCorpusBytesAt,
  readCorpusAst,
  readCorpusSections,
  readCorpusText,
  readSizedCorpusAst,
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

export const readAdmittedCaseLawStoredRaw = async (
  owner: CaseLawPayloadOwner,
  ...args: Parameters<typeof readStoredRawFromS3>
): ReturnType<StoredRawResultReader> => {
  if (owner[payloadOwner] !== "admitted") {
    const [key] = args;
    return Result.err(
      new StoredRawReadError({
        message: "Stored case-law payload is unavailable",
        key,
        cause: new CaseLawPayloadDeniedError({
          message: "The case-law payload generation is unavailable",
          decisionId: owner.decisionId,
        }),
        permanent: true,
      }),
    );
  }
  return await readStoredRawFromS3(...args);
};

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
        if (
          owner[payloadOwner] !== "admitted" ||
          !locations.has(key) ||
          key.startsWith(PACKED_LOCATION_PREFIX)
        ) {
          return Result.err(
            new StoredRawReadError({
              message: "Could not read the case-law envelope object",
              key,
              cause: new CaseLawPayloadDeniedError({
                message: "The object is outside the admitted raw envelope",
                decisionId: owner.decisionId,
              }),
              permanent: true,
            }),
          );
        }
        return await read(key);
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
  envelope: Uint8Array,
  owner: CaseLawPayloadOwner,
) => {
  const storedEnvelope = new TextDecoder().decode(envelope);
  const parts = decodeSourceRawEnvelope(storedEnvelope);
  const references = decodeSourceRawEnvelopeObjects(storedEnvelope);
  const sourceRaw =
    parts === null ? storedEnvelope : encodeSourceRawEnvelope(parts);
  const readObject = bindAdmittedCaseLawEnvelopeObjects({
    owner,
    envelope,
    read: async (key) =>
      await readAdmittedCaseLawStoredRaw(
        owner,
        key,
        LIMITS.corpusPayloadMaxDecompressedBytes,
        AbortSignal.timeout(STORED_RAW_FINGERPRINT_TIMEOUT_MS),
      ),
  });
  const objects = Result.all(
    await Promise.all(
      Object.entries(references).map(async ([part, reference]) => {
        const read = await readObject(reference.location);
        if (Result.isError(read)) {
          return read;
        }
        const bytes = read.value;
        if (bytes === null) {
          return Result.err(
            new StoredRawReadError({
              message: "Stored raw envelope object is absent",
              key: reference.location,
              cause: null,
              permanent: true,
            }),
          );
        }
        return Result.ok([
          part,
          { bytes, contentType: reference.contentType },
        ] as const);
      }),
    ),
  );
  return objects.map((entries) =>
    sourceFingerprint({
      sourceRaw,
      sourceRawObjects: Object.fromEntries(entries),
    }),
  );
};

/** Rebuild a fingerprint input from the raw payload and files stored for it. */
export const sourceFingerprintFromStoredRaw = async (
  key: string,
  owner: CaseLawPayloadOwner,
) => {
  const payload = await readAdmittedCaseLawStoredRaw(owner, key);
  if (Result.isError(payload)) {
    return payload;
  }
  if (payload.value === null) {
    return Result.err(
      new StoredRawReadError({
        message: `Stored payload is missing for ${key}`,
        key,
        cause: null,
        permanent: true,
      }),
    );
  }
  return await fingerprintStoredEnvelope(payload.value, owner);
};
