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

import { isCourtDirectoryJurisdiction } from "@/api/lib/case-law/decision-court-id-sql";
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
  mode?: "attached" | "own-court";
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
type Comparison =
  typeof ABSENT | typeof UNREAD | typeof SAME | typeof DIFFERENT;
const canCorrectCourt = ({
  jurisdiction,
  court,
  docket,
  date,
  part,
}: Record<"jurisdiction" | "court" | "docket" | "date" | "part", Comparison>) =>
  jurisdiction === SAME &&
  court === DIFFERENT &&
  [docket, date, part].every((value) => value === SAME || value === ABSENT);

const single = (value?: string | null) => new Set(value ? [value] : []);
const dateOf = (value: string | null) =>
  value && !isApiDate(value) ? null : single(value);
const courtOf = ({ country, court, courtId }: RulingIdentity) => {
  if (!court.trim()) {
    return single(courtId);
  }
  const input = isCourtDirectoryJurisdiction(country)
    ? { country, court, courtId: courtId ?? undefined }
    : { country, court };
  const id = resolveDecisionCourtId(input);
  return id.isErr() || (courtId && id.value !== courtId)
    ? null
    : single(id.value ?? folded(court));
};

const equalSets = (a: Set<string>, b: Set<string>) =>
  a.size === b.size && a.isSubsetOf(b);
const shareValue = (a: Evidence, b: Evidence) =>
  a !== null && b !== null && !a.isDisjointFrom(b);

/**
 * Whether both sides state a set, one of them several values, and the sets
 * differ: that leaves open which ruling of a joined one a record is. A court
 * is corrected only for the same whole ruling.
 */
const leavesOpen = (a: Evidence, b: Evidence) =>
  a !== null &&
  b !== null &&
  a.size > 0 &&
  b.size > 0 &&
  (a.size > 1 || b.size > 1) &&
  !equalSets(a, b);
const sharedYear =
  /^(?<first>\d{1,3}\s*\p{L}{1,7}\s+\d{1,6})(?:[,;]\s*\d{1,6})+(?<year>\/(?:\d{4}|\d{2}))(?=\D|$)/u;

const readLabel = (
  label: string,
  { country }: RulingIdentity,
  own: boolean,
) => {
  const grammar = decisionDocketGrammarForJurisdiction(country);
  const expanded =
    country === "CZE"
      ? label
          .trim()
          .replace(sharedYear, (match, first: string, year: string) => {
            if (!own) {
              return `${first}${year}`;
            }
            const prefix = first.replace(/\d{1,6}$/u, "");
            return match.replaceAll(/[,;]\s*/gu, () => `${year}, ${prefix}`);
          })
      : label;
  // A comma inside a numeral set stays with the grammar-validated tail.
  const entries =
    country === "CZE" || country === "SVK"
      ? expanded.split(/[,;](?!\s*[ivx]+\.?\s*(?:[,;]|$))/iu)
      : [expanded];
  let complete = true;
  let parts = single();
  const dockets: (string | undefined)[] = [];
  for (const [index, raw] of entries.entries()) {
    const text = foldDecisionIdentifierInput(raw);
    const entry = text.replaceAll(/ ?- ?(?=\d)/gu, "-");
    const reference = readDecisionDocketReference(entry, { grammar });
    const docket = storedDecisionDocketOf(entry, country);
    complete &&= (!!reference && docket.type !== "unparsed") || !label.trim();
    const selector = reference?.selector;
    const stated =
      docket.type === "trimmed"
        ? new Set(docket.removed.toUpperCase().match(/[IVX]+/gu))
        : single(selector?.kind === "part" ? selector.value : null);
    if (stated.size) {
      complete &&= !parts.size || equalSets(parts, stated);
      parts = stated;
    }
    if (index === 0 || own) {
      dockets.push(reference?.family.formatted);
    }
  }
  return { dockets, parts: complete ? parts : null, entries };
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

const consistent = (a: Evidence, b: Evidence, kind: "part" | "ecli") => {
  if (!a || !b || !a.size || !b.size) {
    return a && b && a.union(b);
  }
  if (kind === "part") {
    return equalSets(a, b) ? a : null;
  }
  return a.isDisjointFrom(b) ? null : a.intersection(b);
};

/**
 * Whether an incoming text may replace the stored text of an attached ruling.
 *
 * Evidence that both sides state and that differs refuses it. Evidence that
 * one side does not state never does. A docket that is present but cannot be
 * read is neither: it keeps the stored text and parks the incoming one,
 * unless the printed label is unchanged or a replay names the same leading
 * docket and no later entry repeats it.
 */
export const keepsRulingIdentity = (
  stored: StoredRuling,
  incoming: IncomingRuling,
  {
    mode,
    decisionDate = stored.decisionDate,
    replayCaseNumber,
    printedCaseNumber,
    sourceId,
  }: RulingWriteOptions = {},
): boolean => {
  const { country, identifiers = [] } = stored;
  const date = decisionDate ?? stored.decisionDate;
  const dated = date && isApiDate(date) ? date : null;
  const own = mode === "own-court";
  const compare = (kind: Kind, a: Evidence, b: Evidence) => {
    const incomplete =
      own && (kind === "docket" || kind === "part") && leavesOpen(a, b);
    if (!a || !b || incomplete) {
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
      if (kind === "docket" && country === "CZE" && !dated) {
        const meets = (x: Set<string>, y: Set<string>) =>
          [...x].some((key) => y.has(key.replace(/\/\d{2}(\d{2})$/u, "/$1")));
        return meets(a, b) || meets(b, a) ? ABSENT : DIFFERENT;
      }
      return DIFFERENT;
    }
    return kind === "part" && !equalSets(a, b) ? ABSENT : SAME;
  };
  const label = printedCaseNumber ?? incoming.caseNumber;
  const read = (value: string) => readLabel(value, stored, own);
  const prior = read(stored.caseNumber);
  const next = read(label);
  const keysForDocket = (caseNumber: string) => {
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
    const spellings = numbers.flatMap(family);
    // Count each family once, even when both year spellings are present.
    return own ? spellings.toSorted().slice(0, 1) : spellings;
  };
  const keys = ({ dockets, entries }: ReturnType<typeof read>): Evidence => {
    const result = single();
    for (const number of dockets) {
      if (!number) {
        return entries.some((entry) => entry.trim()) ? null : single();
      }
      const family = keysForDocket(number);
      if (own && !family.length) {
        return null;
      }
      for (const key of family) {
        result.add(key);
      }
    }
    return result;
  };
  let priorKeys = keys(prior);
  let parts = prior.parts;
  let ecli = ecliKeys(country, stored.ecli);
  const labels = new Set([stored.metadata?.["caseNumber"]]);
  for (const { type, value } of identifiers) {
    if (type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
      labels.add(value);
    }
    if (type === DECISION_IDENTIFIER_TYPES.ECLI) {
      ecli = consistent(ecli, ecliKeys(country, value), "ecli");
    }
  }
  const storedDockets = (a: Evidence, b: Evidence) =>
    own ? a && b && a.union(b) : a;
  for (const value of labels) {
    if (typeof value !== "string" || value === stored.caseNumber) {
      continue;
    }
    const printed = read(value);
    const printedKeys = keys(printed);
    if (own || shareValue(priorKeys, printedKeys)) {
      parts = consistent(parts, printed.parts, "part");
    }
    priorKeys = storedDockets(priorKeys, printedKeys);
  }
  const current = ecliKeys(country, incoming.ecli);
  const legacy = ecliKeys(country, incoming.legacyEcli);
  const aliases =
    incoming.ecli && current && legacy ? current.union(legacy) : current;
  const docket = compare("docket", priorKeys, keys(next));
  const jurisdiction = compare(
    "court",
    single(country),
    single(incoming.country),
  );
  const court = compare("court", courtOf(stored), courtOf(incoming));
  const dateMatch = compare(
    "date",
    dateOf(stored.decisionDate),
    dateOf(decisionDate),
  );
  const part = compare("part", parts, next.parts);
  if (own) {
    return canCorrectCourt({
      jurisdiction,
      court,
      docket,
      date: dateMatch,
      part,
    });
  }
  const results = [
    docket,
    jurisdiction,
    court,
    dateMatch,
    part,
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
