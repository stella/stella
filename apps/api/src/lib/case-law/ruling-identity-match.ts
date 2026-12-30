import { eq, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { isApiDate } from "@stll/api-contract/api-date";
import {
  decisionDocketGrammarForJurisdiction,
  foldDecisionIdentifierInput,
  storedDecisionDocketOf,
} from "@stll/api-contract/decision-docket-grammar";
import {
  attachmentYearAlternative,
  docketFamilyKeysToRead,
  readDecisionDocketReference,
} from "@stll/api-contract/decision-docket-reference";
import {
  isWholeEntryIdentifier,
  parseDecisionQuery,
} from "@stll/api-contract/decision-query-intent";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { normalizeUnicode } from "@stll/text-normalize";

import { resolveDecisionCourtId } from "@/api/lib/case-law/decision-court-identity";
import { ecliPublisherSpellings } from "@/api/lib/case-law/ecli-spellings";
import { fallbackEcliComparisonKey } from "@/api/lib/case-law/fallback-decision-identity";
import { logger } from "@/api/lib/observability/logger";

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

type StoredRuling = RulingIdentity & {
  decisionDate: string | null;
  identifiers?: readonly { type: string; value: string }[];
};

type RulingWriteOptions = {
  sourceId?: string;
  printedCaseNumber?: string | undefined;
  decisionDate?: string | null | undefined;
  replayCaseNumber?: string | undefined;
};

type IncomingRuling = RulingIdentity & { legacyEcli?: string | undefined };

// Empty sets are absent. An unread statement must survive even alongside a readable copy.
type Evidence = Set<string> | null;
type Kind = "court" | "date" | "docket" | "part" | "ecli";
const ABSENT = { status: "unknown", reason: "absent" } as const;
const UNREAD = { status: "unknown", reason: "unread" } as const;
const SAME = { status: "same" } as const;
const DIFFERENT = { status: "different" } as const;
const single = (value?: string | null) => new Set(value ? [value] : []);
const dateOf = (value: string | null) =>
  value && !isApiDate(value) ? null : single(value);
const courtOf = ({ country, court, courtId }: RulingIdentity) => {
  if (!court.trim()) {
    return single(courtId);
  }
  const id = resolveDecisionCourtId({ country, court });
  if (id.isErr() && !courtId) {
    return null;
  }
  const resolved = id.unwrapOr(null);
  return resolved && courtId && resolved !== courtId
    ? null
    : single(courtId ?? resolved ?? folded(court));
};

const equalParts = (a: Set<string>, b: Set<string>) =>
  a.size === b.size && a.isSubsetOf(b);
const sharedYear =
  /^(?<first>\d{1,3}\s*\p{L}{1,7}\s+\d{1,6})(?:[,;]\s*\d{1,6})+(?<year>\/(?:\d{4}|\d{2}))(?=\D|$)/u;

const readLabel = (label: string, { country }: RulingIdentity) => {
  const grammar = decisionDocketGrammarForJurisdiction(country);
  const expanded =
    country === "CZE"
      ? label.trim().replace(sharedYear, "$<first>$<year>")
      : label;
  // A comma inside a numeral set stays with the grammar-validated tail.
  const entries =
    country === "CZE" || country === "SVK"
      ? expanded.split(/[,;](?!\s*[ivx]+\.?\s*(?:[,;]|$))/iu)
      : [expanded];
  let complete = true;
  let parts = single();
  const dockets = entries.map((raw) => {
    const text = foldDecisionIdentifierInput(raw);
    const entry = text.replaceAll(/ ?- ?(?=\d)/gu, "-");
    const reference = readDecisionDocketReference(entry, { grammar });
    const docket = storedDecisionDocketOf(entry, country);
    complete &&= !!reference || !label.trim();
    const selector = reference?.selector;
    const stated =
      docket.type === "trimmed"
        ? new Set(docket.removed.toUpperCase().match(/[IVX]+/gu))
        : single(selector?.kind === "part" ? selector.value : null);
    if (stated.size) {
      complete &&= !parts.size || equalParts(parts, stated);
      parts = stated;
    }
    return reference?.family.formatted;
  });
  return { leading: dockets.at(0), parts, complete, entries };
};

const ecliKeys = (country: string, value?: string | null): Evidence => {
  if (!value) {
    return single();
  }
  const spellings = ecliPublisherSpellings(country, value);
  const valid = spellings.some((spelling) => {
    const intent = parseDecisionQuery(spelling);
    return (
      intent.type === "identifier" &&
      intent.kind === "ecli" &&
      isWholeEntryIdentifier(intent)
    );
  });
  return valid ? new Set(spellings.map(fallbackEcliComparisonKey)) : null;
};

const consistent = (a: Evidence, b: Evidence) => {
  if (!a || !b || !a.size || !b.size) {
    return a && b && a.union(b);
  }
  return a.isDisjointFrom(b) ? null : a.intersection(b);
};

export const keepsRulingIdentity = (
  stored: StoredRuling,
  incoming: IncomingRuling,
  {
    decisionDate = stored.decisionDate,
    replayCaseNumber,
    printedCaseNumber,
    sourceId,
  }: RulingWriteOptions = {},
): boolean => {
  const { country, identifiers = [] } = stored;
  const compare = (kind: Kind, a: Evidence, b: Evidence) => {
    if (!a || !b) {
      logger.warn("case_law.ingestion.unread_ruling_evidence", {
        sourceId,
        kind,
        count: !a && !b ? 2 : 1,
      });
      return UNREAD;
    }
    if (!a.size || !b.size) {
      return ABSENT;
    }
    if (a.isDisjointFrom(b)) {
      return DIFFERENT;
    }
    return kind === "part" && !equalParts(a, b) ? ABSENT : SAME;
  };
  const label = printedCaseNumber ?? incoming.caseNumber;
  const read = (value: string) => readLabel(value, stored);
  const prior = read(stored.caseNumber);
  const next = read(label);
  let parts: Evidence = prior.complete ? prior.parts : null;
  let ecli = ecliKeys(country, stored.ecli);
  const labels = new Set([stored.metadata?.["caseNumber"]]);
  for (const { type, value } of identifiers) {
    if (type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
      labels.add(value);
    }
    if (type === DECISION_IDENTIFIER_TYPES.ECLI) {
      ecli = consistent(ecli, ecliKeys(country, value));
    }
  }
  for (const value of labels) {
    if (typeof value !== "string" || value === stored.caseNumber) {
      continue;
    }
    const printed = read(value);
    if (printed.leading && printed.leading === prior.leading) {
      parts = consistent(parts, printed.complete ? printed.parts : null);
    }
  }
  const current = ecliKeys(country, incoming.ecli);
  const legacy = ecliKeys(country, incoming.legacyEcli);
  const aliases =
    incoming.ecli && current && legacy ? current.union(legacy) : current;
  const dated = decisionDate && isApiDate(decisionDate) ? decisionDate : null;
  const keys = ({ leading: caseNumber, entries }: ReturnType<typeof read>) => {
    if (!caseNumber) {
      return entries.some((entry) => entry.trim()) ? null : single();
    }
    const alternate =
      dated &&
      attachmentYearAlternative({
        caseNumber,
        jurisdiction: country,
        decisionDate: dated,
      });
    const family = (number: string) =>
      docketFamilyKeysToRead(number, country, "same_case");
    const numbers = alternate ? [caseNumber, alternate] : [caseNumber];
    return new Set(numbers.flatMap(family));
  };
  const docket = compare("docket", keys(prior), keys(next));
  const results = [
    docket,
    compare("court", single(country), single(incoming.country)),
    compare("court", courtOf(stored), courtOf(incoming)),
    compare("date", dateOf(stored.decisionDate), dateOf(decisionDate)),
    compare("part", parts, next.complete ? next.parts : null),
    compare("ecli", ecli, aliases),
  ];
  if (results.includes(DIFFERENT)) {
    return false;
  }
  if (docket !== UNREAD || folded(label) === folded(stored.caseNumber)) {
    return true;
  }

  // A replay alias can prove only the leader, never a later listed sibling.
  const additional = incoming.metadata?.["additionalCaseNumbers"];
  const first = folded(prior.entries.at(0) ?? stored.caseNumber);
  const second = (value: unknown) =>
    typeof value === "string" &&
    (folded(value) === first ||
      folded(value.replace(/-\s*[IVXLC]+\.?$/iu, "")) === first);
  return (
    replayCaseNumber === stored.caseNumber &&
    !next.entries.slice(1).some(second) &&
    !(Array.isArray(additional) && additional.some(second))
  );
};
