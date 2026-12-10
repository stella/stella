import { Result, TaggedError } from "better-result";

import {
  decodeSourceRawEnvelopeObjects,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { StoredRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";

import { PACKED_LOCATION_PREFIX } from "@/api/lib/legal-search/corpus-location";

export { readCorpusBytesAt as readVerifiedCaseLawPayloadBytes } from "@/api/lib/legal-search/corpus-storage";

/** Payload authority from the row that selected the stored address. */
export type CaseLawPayloadOwner = {
  decisionId: string;
  generation: string;
  available: boolean;
};

export class CaseLawPayloadDeniedError extends TaggedError(
  "CaseLawPayloadDeniedError",
)<{
  message: string;
  decisionId: string;
}> {}

/** The owner and admitted row generation precede any cached or stored byte read. */
export const readAdmittedCaseLawPayload = async <T>(
  owner: CaseLawPayloadOwner,
  read: () => Promise<T>,
): Promise<T> => {
  if (!owner.available) {
    throw new CaseLawPayloadDeniedError({
      message: "The case-law payload generation is unavailable",
      decisionId: owner.decisionId,
    });
  }
  return await read();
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
