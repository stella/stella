import { eq, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import {
  DECISION_DOCKET_GRAMMARS,
  decisionDocketGrammarForJurisdiction,
} from "@stll/api-contract/decision-docket-grammar";
import {
  attachmentYearAlternative,
  docketFamilyKeysToRead,
  readDecisionDocketReference,
} from "@stll/api-contract/decision-docket-reference";
import { normalizeUnicode } from "@stll/text-normalize";

import { resolveDecisionCourtId } from "@/api/lib/case-law/decision-court-identity";
import { fallbackEcliComparisonKey } from "@/api/lib/case-law/fallback-decision-identity";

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
  ecli?: string | null | undefined;
};

const folded = (printed: string) =>
  normalizeUnicode(printed, "NFKD").replaceAll(/\s+/gu, "").toLowerCase();

const courtName = ({ court }: RulingIdentity) => folded(court);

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

// A consolidated Czech pair can print the year only after the second number.
// Reconstruct just the leading reference and let the grammar validate it.
const sharedYear =
  /^(?<first>\d{1,3}\s*\p{L}{1,6}\s+\d{1,6}),\s*\d{1,6}(?<year>\/(?:\d{4}|\d{2}))$/u;

const leadingDocket = ({ country, caseNumber }: RulingIdentity) => {
  const grammar = decisionDocketGrammarForJurisdiction(country);
  const reference = readDecisionDocketReference(caseNumber, { grammar });
  if (
    reference ||
    (grammar !== DECISION_DOCKET_GRAMMARS.CZE &&
      grammar !== DECISION_DOCKET_GRAMMARS.SVK)
  ) {
    return reference;
  }
  const leading =
    grammar === DECISION_DOCKET_GRAMMARS.CZE
      ? caseNumber.trim().replace(sharedYear, "$<first>$<year>")
      : caseNumber;
  const first = leading.split(/[,;]/u, 1).at(0);
  return first ? readDecisionDocketReference(first, { grammar }) : null;
};

type RulingWriteOptions = {
  decisionDate?: string | null | undefined;
  replayCaseNumber?: string | undefined;
};

/** A missing date in an update keeps the stored date. An explicit null clears it. */
export const keepsRulingIdentity = (
  stored: RulingIdentity & { decisionDate: string | null },
  incoming: RulingIdentity & { legacyEcli?: string | undefined },
  {
    decisionDate = stored.decisionDate,
    replayCaseNumber,
  }: RulingWriteOptions = {},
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
  if (stored.ecli && incoming.ecli) {
    const key = fallbackEcliComparisonKey(stored.ecli);
    if (
      key !== fallbackEcliComparisonKey(incoming.ecli) &&
      (!incoming.legacyEcli ||
        key !== fallbackEcliComparisonKey(incoming.legacyEcli))
    ) {
      return false;
    }
  }
  if (folded(incoming.caseNumber) === folded(stored.caseNumber)) {
    return true;
  }

  // A replay can decode an unreadable label or restore a missing part.
  // Even a publisher listing can name the old docket in second place.
  const proved = replayCaseNumber === stored.caseNumber;
  const prior = leadingDocket(stored);
  const next = leadingDocket(incoming);
  if (!prior || !next) {
    return proved;
  }
  if (prior.selector.kind === "part") {
    if (
      next.selector.kind !== "part" ||
      prior.selector.value !== next.selector.value
    ) {
      return false;
    }
  } else if (next.selector.kind === "part" && !proved) {
    return false;
  }
  // Only the leading docket survives every expansion and contraction of a list.
  const keys = (caseNumber: string) =>
    docketFamilyKeysToRead(caseNumber, jurisdiction, "same_case");
  const priorKeys = keys(prior.family.formatted);
  const nextKeys = keys(next.family.formatted);
  if (priorKeys.some((key) => nextKeys.includes(key))) {
    return true;
  }
  if (!decisionDate) {
    return false;
  }
  const alternate = (caseNumber: string, other: string[]) => {
    const number = attachmentYearAlternative({
      caseNumber,
      jurisdiction,
      decisionDate,
    });
    return number !== null && keys(number).some((key) => other.includes(key));
  };
  return (
    alternate(prior.family.formatted, nextKeys) ||
    alternate(next.family.formatted, priorKeys)
  );
};
