import { eq, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import {
  DECISION_DOCKET_GRAMMARS,
  decisionDocketGrammarForJurisdiction,
  storedDecisionDocketOf,
} from "@stll/api-contract/decision-docket-grammar";
import {
  attachmentYearAlternative,
  docketFamilyKeysToRead,
  readDecisionDocketReference,
} from "@stll/api-contract/decision-docket-reference";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { normalizeUnicode } from "@stll/text-normalize";

import { resolveDecisionCourtId } from "@/api/lib/case-law/decision-court-identity";
import { ecliPublisherSpellings } from "@/api/lib/case-law/ecli-spellings";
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
  metadata?: Record<string, unknown> | null;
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

// A consolidated Czech list can print the year only after the last number.
// Reconstruct just the leading reference and let the grammar validate it.
const sharedYear =
  /^(?<first>\d{1,3}\s*\p{L}{1,6}\s+\d{1,6})(?:,\s*\d{1,6})+(?<year>\/(?:\d{4}|\d{2}))$/u;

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

// The storage grammar already validates the entire removed tail, including
// bracketed numerals and sets. A consolidated label can state it at either end.
const printedParts = (country: string, label: string) => {
  const entries = label.split(/[,;](?=\s*\d)/u);
  const parts = new Set<string>();
  for (const entry of new Set([entries.at(0), entries.at(-1)])) {
    if (!entry) {
      continue;
    }
    const docket = storedDecisionDocketOf(entry.trim(), country);
    if (docket.type === "trimmed") {
      for (const numeral of docket.removed.toUpperCase().matchAll(/[IVX]+/gu)) {
        parts.add(numeral[0]);
      }
    }
  }
  return parts;
};

type StoredRuling = RulingIdentity & {
  decisionDate: string | null;
  identifiers?: readonly {
    type: string;
    value: string;
    normalizedValue: string;
  }[];
};

const storedParts = ({
  country,
  caseNumber,
  metadata,
  identifiers = [],
}: StoredRuling) => {
  const parts = printedParts(country, caseNumber);
  if (parts.size) {
    return parts;
  }
  // Additional case numbers can be aliases. Only a printed spelling that
  // storage actually reduces to this primary docket can supply its part.
  const labels = [
    metadata?.["caseNumber"],
    ...identifiers
      .filter(({ type }) => type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER)
      .map(({ value }) => value),
  ];
  for (const label of labels) {
    if (typeof label !== "string" || label === caseNumber) {
      continue;
    }
    const docket = storedDecisionDocketOf(label, country);
    if (
      docket.type === "trimmed" &&
      folded(docket.caseNumber) === folded(caseNumber)
    ) {
      const printed = printedParts(country, label);
      if (printed.size) {
        return printed;
      }
    }
  }
  return parts;
};

type IncomingRuling = RulingIdentity & { legacyEcli?: string | undefined };

// As in the attachment query, the primary ECLI wins. Without one,
// any matching stated identifier suffices.
const sameEcli = (
  { ecli, identifiers = [], country }: StoredRuling,
  incoming: IncomingRuling,
) => {
  if (!incoming.ecli) {
    return true;
  }
  const keys = ecli
    ? [fallbackEcliComparisonKey(ecli)]
    : identifiers
        .filter(({ type }) => type === DECISION_IDENTIFIER_TYPES.ECLI)
        .map(({ normalizedValue }) => normalizedValue);
  const agrees = (value: string) =>
    (ecli ? [value] : ecliPublisherSpellings(country, value)).some((spelling) =>
      keys.includes(fallbackEcliComparisonKey(spelling)),
    );
  return (
    keys.length === 0 ||
    agrees(incoming.ecli) ||
    (incoming.legacyEcli !== undefined && agrees(incoming.legacyEcli))
  );
};

type RulingWriteOptions = {
  printedCaseNumber?: string | undefined;
  decisionDate?: string | null | undefined;
  replayCaseNumber?: string | undefined;
};

/** A missing date in an update keeps the stored date. An explicit null clears it. */
export const keepsRulingIdentity = (
  stored: StoredRuling,
  incoming: IncomingRuling,
  {
    decisionDate = stored.decisionDate,
    replayCaseNumber,
    printedCaseNumber,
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
  if (!sameEcli(stored, incoming)) {
    return false;
  }
  const proved = replayCaseNumber === stored.caseNumber;
  const priorParts = storedParts(stored);
  // Where no part survived storage, compare the forms storage can distinguish.
  const label = priorParts.size
    ? (printedCaseNumber ?? incoming.caseNumber)
    : incoming.caseNumber;
  const nextParts = printedParts(jurisdiction, label);
  if (
    priorParts.size
      ? !priorParts.isSubsetOf(nextParts) || priorParts.size !== nextParts.size
      : nextParts.size > 0 && !proved
  ) {
    return false;
  }
  if (folded(label) === folded(stored.caseNumber)) {
    return true;
  }

  const prior = leadingDocket(stored);
  const next = leadingDocket({ ...incoming, caseNumber: label });
  if (!prior || !next) {
    const aliases = incoming.metadata?.["additionalCaseNumbers"];
    const first =
      stored.caseNumber.split(/[,;]/u, 1).at(0) ?? stored.caseNumber;
    const matchesStored = (value: unknown) =>
      typeof value === "string" && folded(value) === folded(first);
    return (
      proved &&
      !label.split(/[,;]/u).slice(1).some(matchesStored) &&
      !(Array.isArray(aliases) && aliases.some(matchesStored))
    );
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
