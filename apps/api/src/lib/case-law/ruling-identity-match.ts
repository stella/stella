import { eq, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { caseNumberMatchKey } from "@stll/api-contract/case-number-match-key";
import { decisionDocketGrammarForJurisdiction } from "@stll/api-contract/decision-docket-grammar";
import { readDecisionDocketReference } from "@stll/api-contract/decision-docket-reference";
import { normalizeUnicode } from "@stll/text-normalize";

type RepublishedRulingCourtColumns = {
  court: SQL | PgColumn;
  courtId: SQL | PgColumn;
};

type RepublishedRulingObservedCourt = {
  court: string | SQL | PgColumn | null | undefined;
  courtId: string | SQL | PgColumn | null | undefined;
};

export const rulingCourtNameKeySql = (court: SQL | PgColumn): SQL => sql`
  lower(regexp_replace(normalize(${court}, NFKD), '[[:space:]]+', '', 'g'))
`;

/** Same court: equal court ids when both sides have one, else equal names. */
export const republishedRulingCourtPredicate = (
  observed: RepublishedRulingObservedCourt,
  columns: RepublishedRulingCourtColumns,
): SQL => {
  const nameMatches = eq(
    rulingCourtNameKeySql(columns.court),
    rulingCourtNameKeySql(
      typeof observed.court === "string"
        ? sql`${observed.court}`
        : (observed.court ?? sql``),
    ),
  );
  if (observed.courtId === undefined || observed.courtId === null) {
    return nameMatches;
  }
  return sql`(
    (${columns.courtId} IS NOT NULL AND ${observed.courtId} IS NOT NULL
      AND ${columns.courtId} = ${observed.courtId})
    OR ((${columns.courtId} IS NULL OR ${observed.courtId} IS NULL)
      AND ${nameMatches})
  )`;
};

type RulingIdentity = {
  country: string;
  court: string;
  courtId?: string | null | undefined;
  caseNumber: string;
};

const courtKey = (name: string) =>
  normalizeUnicode(name, "NFKD").replaceAll(/\s+/gu, "").toLowerCase();

/** A missing date in an update keeps the stored date. An explicit null clears it. */
export const keepsRulingIdentity = ({
  stored,
  incoming,
  decisionDate,
}: {
  stored: RulingIdentity & { decisionDate: string | null };
  incoming: RulingIdentity;
  decisionDate: string | null | undefined;
}): boolean => {
  if (
    stored.country !== incoming.country ||
    (stored.decisionDate !== null &&
      decisionDate !== undefined &&
      stored.decisionDate !== decisionDate)
  ) {
    return false;
  }
  const sameCourt =
    stored.courtId && incoming.courtId
      ? stored.courtId === incoming.courtId
      : courtKey(stored.court) === courtKey(incoming.court);
  if (!sameCourt && (stored.courtId || stored.court.trim())) {
    return false;
  }
  if (stored.caseNumber === incoming.caseNumber) {
    return true;
  }
  const grammar = decisionDocketGrammarForJurisdiction(stored.country);
  if (grammar === null) {
    return false;
  }
  const prior = readDecisionDocketReference(stored.caseNumber, {
    grammar,
  })?.family;
  const next = readDecisionDocketReference(incoming.caseNumber, {
    grammar,
  })?.family;
  if (!prior || !next) {
    return false;
  }
  // Shorten only a grammar-recognised full year on one side. Two explicit
  // centuries, or document numbers following a filing year, stay distinct.
  return (
    prior.canonical === next.canonical ||
    (sameCourt &&
      stored.decisionDate !== null &&
      ((prior.filingYear.type === "known" &&
        next.filingYear.type !== "known" &&
        caseNumberMatchKey(prior.canonical) === next.canonical) ||
        (next.filingYear.type === "known" &&
          prior.filingYear.type !== "known" &&
          caseNumberMatchKey(next.canonical) === prior.canonical)))
  );
};
