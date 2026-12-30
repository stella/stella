import { eq, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import {
  canonicalDecisionIdentifierKey,
  DECISION_DOCKET_GRAMMARS,
} from "@stll/api-contract/decision-docket-grammar";
import {
  attachmentYearAlternative,
  docketFamilyKeysToRead,
  readDecisionDocketReference,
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

const courtName = ({ court }: RulingIdentity) =>
  normalizeUnicode(court, "NFKD").replaceAll(/\s+/gu, "").toLowerCase();

const courtKey = (identity: RulingIdentity) =>
  identity.courtId ??
  resolveDecisionCourtId({
    country: identity.country,
    court: identity.court,
  }).unwrapOr(null) ??
  courtName(identity);

/** A row stored before its court had an id is that court by its name. */
const sameCourt = (stored: RulingIdentity, incoming: RulingIdentity) =>
  courtKey(stored) === courtKey(incoming) ||
  ((stored.courtId ?? null) === null &&
    courtName(stored) === courtName(incoming));

/** A missing date in an update keeps the stored date. An explicit null clears it. */
export const keepsRulingIdentity = (
  stored: RulingIdentity & { decisionDate: string | null },
  incoming: RulingIdentity,
  decisionDate = stored.decisionDate,
): boolean => {
  const { country: jurisdiction } = stored;
  if (
    jurisdiction !== incoming.country ||
    (stored.decisionDate && stored.decisionDate !== decisionDate)
  ) {
    return false;
  }
  if ((stored.courtId || stored.court.trim()) && !sameCourt(stored, incoming)) {
    return false;
  }
  if (
    canonicalDecisionIdentifierKey(stored.caseNumber) ===
    canonicalDecisionIdentifierKey(incoming.caseNumber)
  ) {
    return true;
  }
  const keysOf = (number: string) =>
    docketFamilyKeysToRead(number, jurisdiction, "same_case");
  // A Czech row can still hold several dockets as one label; it is each of
  // them. No Czech docket contains a comma.
  const grammar = DECISION_DOCKET_GRAMMARS.CZE;
  const membersOf = (number: string) =>
    jurisdiction === grammar.jurisdiction && keysOf(number).length === 0
      ? number.split(/[,;]/u)
      : [number];
  const keys = (number: string) => membersOf(number).flatMap(keysOf);
  const prior = keys(stored.caseNumber);
  const next = keys(incoming.caseNumber);
  const match = prior.some((key) => next.includes(key));
  // A first date the input supplies names the filing year as a stored one does.
  const date = decisionDate;
  if (match || !date) {
    return match;
  }
  // A sheet names a page of the file, not another ruling of this court and day.
  const alternate = (caseNumber: string, other: string[]) =>
    membersOf(caseNumber).some((member) => {
      const reference = readDecisionDocketReference(member, { grammar });
      const number = attachmentYearAlternative({
        caseNumber: reference?.family.formatted ?? member,
        jurisdiction,
        decisionDate: date,
      });
      return (
        number !== null && keysOf(number).some((key) => other.includes(key))
      );
    });
  return (
    alternate(stored.caseNumber, next) || alternate(incoming.caseNumber, prior)
  );
};
