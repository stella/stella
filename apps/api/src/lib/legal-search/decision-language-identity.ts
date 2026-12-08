/**
 * What makes two decision rows language versions of one decision, read from
 * the identity their source declares ({@link DECISION_LANGUAGE_IDENTITY}).
 */
import { panic } from "better-result";

import {
  DECISION_LANGUAGE_IDENTITY,
  type DecisionLanguageIdentity,
} from "@stll/case-law-ingestion-core/adapter-manifest";

import {
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";

/**
 * Refuse a result its source cannot identify: one keyed by source document
 * without a document identity, which would otherwise fall back to matching
 * rows by their reference.
 */
export const assertDecisionLanguageIdentity = ({
  languageIdentity,
  sourceDocumentId,
}: {
  languageIdentity: DecisionLanguageIdentity;
  sourceDocumentId: string | undefined;
}): void => {
  if (
    languageIdentity !== DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET &&
    sourceDocumentId === undefined
  ) {
    throw new UnpersistableDecisionFieldError({
      message: "Decisions of this source need a publisher document identity",
      field: UNPERSISTABLE_DECISION_FIELDS.SOURCE_DOCUMENT_ID,
    });
  }
};

/**
 * Refuse a supplement where decisions are not grouped by docket: supplements
 * find their judgment by court, docket and language, which such a source
 * does not treat as an identity.
 */
export const assertDocketKeyedSupplementAllowed = (
  languageIdentity: DecisionLanguageIdentity,
): void => {
  if (languageIdentity !== DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET) {
    throw new UnpersistableDecisionFieldError({
      message: "Decisions of this source take no docket-keyed supplements",
      field: UNPERSISTABLE_DECISION_FIELDS.SUPPLEMENT,
    });
  }
};

type ReplayIdentityFields = {
  caseNumber: string;
  country: string;
  language: string;
  sourceDocumentId: string | null;
};

/**
 * What must not change for a re-parsed payload to still be the row it was
 * read from, compared as a whole. Where decisions are keyed by docket, the
 * docket is part of the identity. Where they are keyed by publisher
 * document, the reference is not: it is derived from the payload and may be
 * corrected, as a docket upgraded to its reporter citation. The document,
 * language and jurisdiction then are the identity.
 */
export const decisionReplayIdentity = (
  languageIdentity: DecisionLanguageIdentity,
  { caseNumber, country, language, sourceDocumentId }: ReplayIdentityFields,
) => {
  switch (languageIdentity) {
    case DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET:
      return { caseNumber, language, sourceDocumentId };
    case DECISION_LANGUAGE_IDENTITY.ECLI_OR_SOURCE_DOCUMENT:
    case DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT:
      return { country, language, sourceDocumentId };
    default: {
      languageIdentity satisfies never;
      return panic(`Unhandled language identity: ${String(languageIdentity)}`);
    }
  }
};

type DecisionLanguageGroupKeyOptions = {
  caseNumber: string;
  ecli: string | undefined;
  languageIdentity: DecisionLanguageIdentity;
  sourceDocumentId: string | undefined;
  sourceId: string;
};

export const decisionLanguageGroupKey = ({
  caseNumber,
  ecli,
  languageIdentity,
  sourceDocumentId,
  sourceId,
}: DecisionLanguageGroupKeyOptions): string => {
  switch (languageIdentity) {
    case DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET:
      return ecli || `${sourceId}:${caseNumber}`;
    case DECISION_LANGUAGE_IDENTITY.ECLI_OR_SOURCE_DOCUMENT:
      if (ecli) {
        return ecli;
      }
      break;
    case DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT:
      break;
    default: {
      languageIdentity satisfies never;
      return panic(`Unhandled language identity: ${String(languageIdentity)}`);
    }
  }
  return sourceDocumentId === undefined
    ? panic(
        `A decision of source ${sourceId} reached the write without its identity`,
      )
    : `${sourceId}:document:${sourceDocumentId}`;
};
