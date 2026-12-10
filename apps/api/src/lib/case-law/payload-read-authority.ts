import { Result } from "better-result";

import { CaseLawPayloadDeniedError } from "@/api/lib/case-law/payload-denied-error";
import {
  type CorpusAstReadOptions,
  readCorpusAst,
} from "@/api/lib/legal-search/corpus-storage";

/** Payload authority from the row that selected the stored address. */
const payloadOwner: unique symbol = Symbol("case law payload owner");

type CaseLawPayloadGeneration = {
  readonly decisionId: string;
  readonly generation: string;
};

export type CaseLawPayloadOwner = CaseLawPayloadGeneration & {
  readonly [payloadOwner]: "admitted" | "denied";
};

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

/** Later row resolutions deny an unavailable generation while its bytes remain. */
export const caseLawPayloadDenial = (owner: CaseLawPayloadOwner) =>
  owner[payloadOwner] === "admitted"
    ? null
    : new CaseLawPayloadDeniedError({
        message: "The case-law payload generation is unavailable",
        decisionId: owner.decisionId,
      });

/** Read with the tombstone connection chosen by the caller's authority. */
export const readAdmittedCaseLawAstWithTombstones = async (
  owner: CaseLawPayloadOwner,
  key: string,
  options: CorpusAstReadOptions,
) => {
  const denial = caseLawPayloadDenial(owner);
  return denial === null
    ? Result.ok(await readCorpusAst(key, options))
    : Result.err(denial);
};
