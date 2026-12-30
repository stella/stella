import { eq, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import {
  attachmentYearAlternative,
  docketFamilyKeysToRead,
} from "@stll/api-contract/decision-docket-reference";
import { normalizeUnicode } from "@stll/text-normalize";

import { resolveDecisionCourtId } from "@/api/lib/case-law/decision-court-identity";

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

const courtKey = ({ country, court, courtId }: RulingIdentity) =>
  courtId ??
  resolveDecisionCourtId({ country, court }).unwrapOr(null) ??
  normalizeUnicode(court, "NFKD").replaceAll(/\s+/gu, "").toLowerCase();

/** A missing date in an update keeps the stored date. An explicit null clears it. */
export const keepsRulingIdentity = (
  stored: RulingIdentity & { decisionDate: string | null },
  incoming: RulingIdentity,
  decisionDate = stored.decisionDate,
): boolean => {
  const { country: jurisdiction, decisionDate: date } = stored;
  if (jurisdiction !== incoming.country || (date && date !== decisionDate)) {
    return false;
  }
  if (
    (stored.courtId || stored.court.trim()) &&
    courtKey(stored) !== courtKey(incoming)
  ) {
    return false;
  }
  if (stored.caseNumber === incoming.caseNumber) {
    return true;
  }
  const keys = (number: string) =>
    docketFamilyKeysToRead(number, jurisdiction, "same_case");
  const prior = keys(stored.caseNumber);
  const next = keys(incoming.caseNumber);
  const match = prior.some((key) => next.includes(key));
  if (match || !date) {
    return match;
  }
  const alternate = (caseNumber: string, other: string[]) => {
    const number = attachmentYearAlternative({
      caseNumber,
      jurisdiction,
      decisionDate: date,
    });
    return number !== null && keys(number).some((key) => other.includes(key));
  };
  return (
    alternate(stored.caseNumber, next) || alternate(incoming.caseNumber, prior)
  );
};
