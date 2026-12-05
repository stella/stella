import { sql } from "drizzle-orm";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import { citationReferenceIdentity } from "@/api/handlers/case-law/citations/decision-references";

/** Derive a fixture's key with the same owner as the cited row writer. */
export const citationFixtureKeyOf = (
  text: string,
  citingJurisdiction?: string,
) =>
  citationReferenceIdentity({
    citationText: text,
    identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    identifierValue: text,
    citedCourtCountry: null,
    citingJurisdiction,
  }).citationKey;

/** Seed exact legacy bytes without treating them as proof of canonicalization. */
export const legacyCitationKeyFixture = (value: string | null) => sql`${value}`;
