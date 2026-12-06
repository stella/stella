import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { citationReferenceIdentity } from "@/api/handlers/case-law/citations/decision-references";

/** Derive a fixture's key with the same owner as the cited row writer. */
export const citationFixtureKeyOf = (
  text: string | null,
  citingJurisdiction?: string,
) =>
  text === null
    ? null
    : citationReferenceIdentity({
        citationText: text,
        identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        identifierValue: text,
        citedCourtCountry: null,
        citingJurisdiction,
      }).citationKey;
