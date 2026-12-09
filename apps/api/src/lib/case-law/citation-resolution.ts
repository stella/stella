// parser-output-unchanged: [case-law-citations] graph admission waits in the lock queue; extracted citations are unchanged.
/**
 * Citation resolution: link a citation to the decision it cites.
 *
 * Both sides carry the same typed, canonical identifier. Docket-only legacy
 * rows keep their `citation_key` bridge until the bounded identifier backfill
 * projects them. Resolution is therefore an indexed equality join rather
 * than a scan. The work happens inside one statement per batch: nothing about
 * it scales with corpus size, and a run can stop and resume anywhere.
 *
 * Every rule that keeps a link honest is a filter in the join rather than a
 * check afterwards:
 *
 * - **Jurisdiction.** A case number is only unique within its own court
 *   system; the same string means different cases in different countries.
 *   Which corpora a citation may reach is declared per jurisdiction in
 *   `citation-jurisdiction-policy.ts`, not decided here. An unmarked citation
 *   reaches the declared reach; one whose text marks the cited court's state
 *   (`cited_court_country`) reaches that state's holding and nothing else.
 * - **Time.** A decision cannot cite one published after it. This is the
 *   rule that catches a coincidental key collision with a later case, which
 *   is otherwise indistinguishable from a real citation. A document number
 *   (`DECISION_DOCUMENT_NUMBER_TYPES`, never a case or file number) is the
 *   one exception: it numbers one issued document, so a citation naming it
 *   whole names that document whatever the dates say, as a legal-force stamp
 *   added to a decision later names its appeal decision. Only where the
 *   issuer numbers every document in one register: a source declares that
 *   (`referenceNumberScope`), and one that numbers orders and decisions in
 *   separate series of one shape keeps the time rule. When no holder
 *   passes the time rule and exactly one later decision of such a source
 *   holds the cited document number, the link goes there under its own rule
 *   (`order-exempt-document-number`); several later holders leave the row
 *   ambiguous.
 * - **Uniqueness.** A key matching more than one decision is ambiguous, and
 *   an ambiguous link is worse than none: it puts a wrong edge in the
 *   citation graph and thus a wrong number in the authority ranking. Those
 *   rows are recorded as `ambiguous` for the adjudication tier to pick up.
 * - **The text names the sheet.** The first adjudication rule, and the only
 *   one that reads an identity rather than a word. One docket names a case
 *   file, and a court can rule in it more than once, so the docket alone
 *   leaves those decisions indistinguishable. The court names the one it
 *   means by the sheet the document sits on — "č. j. 8 As 287/2020-33" —
 *   which a candidate is known to carry from its recorded sheet or an ECLI
 *   in a sheet scheme (`SQL_READ_SHEET_SOURCES`), read as a lookup reads
 *   them. A sheet known only from a docket spelling is left to a lookup.
 *   When exactly one time-valid candidate answers to it, the link goes
 *   there.
 * - **The text names the date.** The second adjudication rule, for the
 *   citations that print no sheet: "rozsudek … ze dne 17. 2. 2021, č. j. …".
 *   When exactly one candidate carries that date, the link goes there. Two
 *   decisions of one file issued on one day leave the row ambiguous, which is
 *   what it is.
 * - **The text names the type.** The third adjudication rule. A citation is
 *   usually introduced with the decision's type ("nález sp. zn. …",
 *   "usnesením … č. j. …"); the extractor keeps that word as
 *   `cited_decision_type_hint`. When the key has several time-valid holders
 *   and exactly one is of the named type, the link goes there: no inference,
 *   the citing court said so. A hint that names none of them is a word the
 *   corpus cannot use and the next rule applies; one that names several
 *   leaves the row ambiguous, since the next rule would contradict the text.
 * - **The text names the court.** The fourth adjudication rule. Regional
 *   courts number files independently, so `65 A 3/2025` exists at several of
 *   them and the key alone never links a citation of a regional decision.
 *   The citing sentence says which court ("rozsudek Krajského soudu v
 *   Českých Budějovicích ze dne …, č. j. …"); the extractor keeps that
 *   phrase as `cited_court_hint`, and when exactly one time-valid holder
 *   sits at that court the link goes there. Both sides are compared through
 *   one normalization (`courtNameKeySql`), since the phrase is inflected and
 *   the stored name is not.
 * - **One file, one merits decision.** The fifth adjudication rule, and the
 *   one structural exception to uniqueness. A constitutional court keeps one
 *   docket number for a whole file, so the nález on the merits and the
 *   procedural orders issued along the way all canonicalize to the same key.
 *   A citation of that key means the nález: nobody cites an interim order by
 *   the file number alone. When every time-valid candidate sits at one court
 *   and exactly one of them is a merits decision while all the others are
 *   procedural orders, the link goes to the merits decision. Any other mix
 *   (two nálezy, an untyped candidate, a second court) stays ambiguous.
 *
 * The outcome lands in `resolution_status`, not in the nullability of
 * `cited_decision_id`. A null foreign key cannot distinguish "not examined
 * yet" from "examined, nothing honest to link to", so the scan's predicate
 * never emptied and every unresolvable row was re-examined on every pass
 * forever. With the outcome recorded, the pending set burns down.
 *
 * Two structural bounds keep one batch's cost independent of how popular a
 * key is: candidates are read through a `LATERAL (… LIMIT cap)` (a handful is
 * all uniqueness and the one-file rule need to know; a key held by more is
 * ambiguous without looking further), and the walk is a strict keyset over
 * `(citing_decision_id, id)`. The citing-side axis is deliberate: citation
 * ids and decision ids are both uuidv7, so walking citations in citing-
 * decision order reads the decisions table in insertion order rather than at
 * random.
 *
 * `citations/reference-resolution.ts` states the same doctrine as a function
 * of one reference's holders; `reference-resolution.db.test.ts` holds the two
 * to one outcome, rule and target. A rule changed here changes there.
 */

import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { isCaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import {
  DECISION_ECLI_SHEET_SCHEMES,
  DECISION_SHEET_SOURCES,
  DECISION_STATED_SHEET_MAX_DIGITS,
} from "@stll/api-contract/decision-query-intent";
import type { DecisionSheetSource } from "@stll/api-contract/decision-query-intent";
import { ACROSS_KINDS_REFERENCE_NUMBER_ADAPTER_KEYS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { sanitizeErrorAttributesForOutput } from "@stll/errors";
import {
  DECISION_DOCUMENT_NUMBER_TYPES,
  DECISION_IDENTIFIER_TYPES,
} from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawCitationArrivals,
  caseLawCitationResolutionProgress,
  caseLawCitations,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  caseNumberKeyAmongSql,
  caseNumberKeysMatchSql,
  caseNumberMatchKeySql,
  wholeDocumentNumberSql,
} from "@/api/lib/case-law/case-number-match-key";
import type { CitationCourtCountry } from "@/api/lib/case-law/citation-court-country";
import { courtNameKeySql } from "@/api/lib/case-law/citation-court-hint";
import {
  CITATION_DECISION_TYPE_HINT_FAMILIES,
  CITATION_DECISION_TYPE_HINTS,
} from "@/api/lib/case-law/citation-decision-type-hint";
import {
  type CitationGraphTransaction,
  type ExclusiveCitationGraphTransaction,
  queueCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  citationIdentifierMatchKeyPendingSql,
  citationIdentifierMatchKeySql,
} from "@/api/lib/case-law/citation-identifier-match-key";
import {
  citationCourtCountryReachRows,
  citationResolutionPolicyRows,
  heldWithin,
} from "@/api/lib/case-law/citation-jurisdiction-policy";
import {
  CITATION_CANDIDATE_SCAN_CAP,
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_RULES,
  CITATION_RESOLUTION_SCOPE,
  CITATION_RESOLUTION_STATUS,
  CITATION_RESOLUTION_STATUSES,
  citationReopenableByKeySql,
  type CitationResolutionRule,
  type CitationResolutionStatus,
  countsByRule,
  effectiveCitationIdentifierTypeSql,
  effectiveCitationIdentifierValueSql,
  MERITS_DECISION_TYPES,
  PROCEDURAL_DECISION_TYPES,
  unsettledCitationSql,
} from "@/api/lib/case-law/citation-resolution-status";
import {
  CITATION_ARRIVAL_SETTLE_CAP,
  type ReopenedCitations,
} from "@/api/lib/case-law/citation-resolution-transitions";
import { languageGroupWorkKeySql } from "@/api/lib/case-law/decision-work";
import {
  identifierTypeReadSql,
  retypeLinkedTypesHeldIn,
  retypeLinkedTypesSql,
} from "@/api/lib/case-law/identifier-retypes";
import { executedRows } from "@/api/lib/db/executed-rows";
import { errorSystemFields } from "@/api/lib/errors/utils";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { pgErrorFields } from "@/api/lib/pg-error";
import {
  brandPersistedCaseLawCitationId,
  brandPersistedCaseLawDecisionId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/** Read-only queries need SQL execution without the graph mutation capability. */
type CitationResolutionTx = {
  execute: (query: SQL) => Promise<unknown>;
};

const decisionTypeArray = (types: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    types.map((type) => sql`${type}`),
    sql`, `,
  )}]::varchar[]`;

/** A digit run as a number reads, so `033` and `33` compare equal. */
const numeralSql = (digits: SQL): SQL =>
  sql`regexp_replace(${digits}, '^0+(?=[0-9])', '')`;

/** A file key's numbers in order, without leading zeros: `8.287.2020`. */
const familyNumbersSql = (familyKey: SQL): SQL => sql`
  btrim(regexp_replace(regexp_replace(
    '.' || regexp_replace(${familyKey}, '[^0-9]+', '.', 'g') || '.',
    '\\.0+(?=[0-9])', '.', 'g'),
    '\\.\\.+', '.', 'g'), '.')`;

const ECLI_SHEET_SCHEMES = Object.keys(DECISION_ECLI_SHEET_SCHEMES);

/** An ECLI's ordinal: everything after its fourth colon, or null. */
const ecliOrdinalSql = (ecli: SQL): SQL =>
  sql`substring(${ecli} from '^(?:[^:]*:){4}(.*)$')`;

/**
 * The all-digit segments of an ordinal before its last one, each without
 * leading zeros, between dots: `8.As.287.2020.33` reads `.8.287.2020.`.
 */
const ecliLeadingNumbersSql = (ordinal: SQL): SQL => sql`
  regexp_replace(regexp_replace(
    '.' || regexp_replace(${ordinal}, '\\.?[^.]*$', '') || '.',
    '\\.(?=\\.)|\\.[^.]*[^0-9.][^.]*(?=\\.)', '', 'g'),
    '\\.0+(?=[0-9])', '.', 'g')`;

const identifierValuesSql = (
  holder: SQL,
  type: DecisionIdentifierType,
): SQL => sql`
  SELECT sheet_identifier.value
    FROM ${caseLawDecisionIdentifiers} sheet_identifier
   WHERE sheet_identifier.decision_id = ${holder}.id
     AND sheet_identifier.type = ${type}`;

/**
 * Whether the resolver's SQL adjudicates a cited sheet from a sheet source.
 *
 * - `read`: `values` is where the source is stored on a candidate, as a
 *   relation of text values, read where a lookup (`readDecisionIdentityHits`)
 *   reads it.
 * - `lookup-only`: the source is read by a lookup alone. A docket spelling
 *   is read there through its jurisdiction's grammar (citation prefixes,
 *   junk tails, case-sensitive registry marks), which SQL cannot reproduce
 *   without mirroring the grammar by hand, so a citation is not resolved on
 *   a sheet known only from one.
 */
type SheetSourceSql =
  | { kind: "read"; values: (holder: SQL) => SQL }
  | { kind: "lookup-only"; reason: string };

const DOCKET_READ_BY_GRAMMAR =
  "a docket spelling is read through its jurisdiction's grammar";

/**
 * Every sheet source's disposition in SQL. Total, so a source added to
 * `DECISION_SHEET_SOURCES` must be declared read or lookup-only here. The
 * recorded sheet is the metadata the adapter wrote, never the `sheet_number`
 * column, which the public reader is not granted.
 */
const SHEET_SOURCE_SQL = {
  "case-number": { kind: "lookup-only", reason: DOCKET_READ_BY_GRAMMAR },
  "published-case-number": {
    kind: "lookup-only",
    reason: DOCKET_READ_BY_GRAMMAR,
  },
  "case-number-identifier": {
    kind: "lookup-only",
    reason: DOCKET_READ_BY_GRAMMAR,
  },
  "recorded-sheet": {
    kind: "read",
    values: (holder) => sql`VALUES (${holder}.metadata ->> 'sheetNumber')`,
  },
  ecli: {
    kind: "read",
    values: (holder) => sql`VALUES (${holder}.ecli::text)`,
  },
  "ecli-identifier": {
    kind: "read",
    values: (holder) =>
      identifierValuesSql(holder, DECISION_IDENTIFIER_TYPES.ECLI),
  },
} as const satisfies Record<DecisionSheetSource, SheetSourceSql>;

type SqlReadSheetSource = {
  [
    TSource in DecisionSheetSource
  ]: (typeof SHEET_SOURCE_SQL)[TSource]["kind"] extends "read"
    ? TSource
    : never;
}[DecisionSheetSource];

type SqlReadSheetSourceEntry = Extract<
  (typeof DECISION_SHEET_SOURCES)[number],
  { source: SqlReadSheetSource }
>;

const SQL_READ_SHEET_SOURCE_ENTRIES = DECISION_SHEET_SOURCES.filter(
  (entry): entry is SqlReadSheetSourceEntry =>
    SHEET_SOURCE_SQL[entry.source].kind === "read",
);

/**
 * The sheet sources the resolver's SQL adjudicates from, which a lookup
 * restricted to them (`resolveDecisionIdentity`'s `sheetSources`) must agree
 * with.
 */
export const SQL_READ_SHEET_SOURCES: ReadonlySet<DecisionSheetSource> = new Set(
  SQL_READ_SHEET_SOURCE_ENTRIES.map(({ source }) => source),
);

type CitedSheet = {
  /** The printed sheet, digits only. */
  sheetNumber: SQL;
  /** The cited file's key, as a citation's `citation_key` holds it. */
  familyKey: SQL;
};

/**
 * The readings of the sources SQL reads, each the predicate that a value
 * carries the cited sheet of the cited file. Total over exactly those
 * readings, so declaring a docket source `read` fails typecheck until a
 * docket reading exists here. The function a lookup reads them by is
 * `selectorsOfHit` in `decision-query-intent.ts`;
 * `citation-sheet-sources.db.test.ts` holds the two to one answer.
 */
const SHEET_READING_SQL = {
  // The segment after this file's own numbers, in a scheme that puts the
  // sheet there (`ecliSheetOf`).
  ecli: (value, { familyKey, sheetNumber }) => {
    const ordinal = ecliOrdinalSql(value);
    const last = sql`substring(${ordinal} from '([^.]*)$')`;
    const suffix = sql`('.' || ${familyNumbersSql(familyKey)} || '.')`;
    return sql`(
          upper(split_part(${value}, ':', 2) || ':' || split_part(${value}, ':', 3))
            IN (${sql.join(
              ECLI_SHEET_SCHEMES.map((scheme) => sql`${scheme}`),
              sql`, `,
            )})
      AND ${last} ~ '^[0-9]+$'
      AND ${numeralSql(last)} = ${numeralSql(sheetNumber)}
      AND ${familyNumbersSql(familyKey)} <> ''
      AND right(${ecliLeadingNumbersSql(ordinal)}, length(${suffix})) = ${suffix}
    )`;
  },
  // A sheet of the file it was split from only: the candidate's stored
  // docket, which the adapter split it off, is the cited file under the
  // citation key and read as a file by its grammar at ingestion
  // (`docket_family_key`). The key alone folds the letter case a grammar
  // keeps (`NAD 224/2014` reads as no file).
  stated: (value, { sheetNumber, familyKey }, holder) => sql`(
        btrim(${value}) ~ ${String.raw`^[0-9]{1,${String(DECISION_STATED_SHEET_MAX_DIGITS)}}$`}
    AND ${numeralSql(sql`btrim(${value})`)} = ${numeralSql(sheetNumber)}
    AND ${caseNumberKeysMatchSql(sql`${holder}.citation_key`, familyKey)}
    AND ${holder}.docket_family_key IS NOT NULL
  )`,
} as const satisfies Record<
  SqlReadSheetSourceEntry["reading"],
  (value: SQL, cited: CitedSheet, holder: SQL) => SQL
>;

/**
 * The candidate columns `holderAnswersSheetSql` reads, which every relation
 * it is applied to must carry.
 */
const HOLDER_SHEET_COLUMNS = [
  "metadata",
  "citation_key",
  "docket_family_key",
] as const;

const holderSheetColumnsSql = (holder: SQL): SQL =>
  sql.join(
    HOLDER_SHEET_COLUMNS.map((column) => sql`${holder}.${sql.raw(column)}`),
    sql`, `,
  );

type HolderAnswersSheetSqlOptions = CitedSheet & {
  /** The candidate decision's alias. */
  holder: SQL;
};

/**
 * A candidate that answers to the sheet the citing text printed, known from
 * a sheet source SQL reads (`SQL_READ_SHEET_SOURCES`): the sheet recorded
 * off its stored docket of the cited file, or an ECLI in a sheet scheme. The court prints the sheet the document sits on
 * ("č. j. 8 As 287/2020-33"); a sheet known only from a docket spelling is
 * left to a lookup, so such a citation stays unresolved rather than resolved
 * by a reading that disagrees with the lookup's. The sheet travels as a bind
 * parameter, never as a pattern.
 */
export const holderAnswersSheetSql = ({
  holder,
  sheetNumber,
  familyKey,
}: HolderAnswersSheetSqlOptions): SQL => {
  const value = sql.raw("sheet_source.value");
  return sql`(
    ${sheetNumber} IS NOT NULL
    AND (${sql.join(
      SQL_READ_SHEET_SOURCE_ENTRIES.map(
        ({ source, reading }) => sql`EXISTS (
          SELECT 1
            FROM (${SHEET_SOURCE_SQL[source].values(holder)}) AS sheet_source(value)
           WHERE ${SHEET_READING_SQL[reading](value, { sheetNumber, familyKey }, holder)}
        )`,
      ),
      sql` OR `,
    )})
  )`;
};

/**
 * A candidate's stored decision type as the type rules compare it: folded by
 * the database's own `lower()`, under the column's collation, and matched
 * against the lowercase spellings of `citation-decision-type-hint.ts` and the
 * merits/procedural lists.
 */
export const decisionTypeKeySql = (holder: SQL): SQL =>
  sql`lower(${holder}.decision_type)`;

/**
 * The hint vocabulary as a CTE, one row per family: which stored
 * `decision_type` spellings a citation's hint names. Built per call from the
 * same constants the extractor writes, so the two cannot drift.
 */
const hintFamilyCte = (): SQL =>
  sql`hint_family(hint, decision_types) AS (
    SELECT h.hint, h.decision_types
      FROM jsonb_to_recordset(${JSON.stringify(
        CITATION_DECISION_TYPE_HINTS.map((hint) => ({
          hint,
          decision_types: CITATION_DECISION_TYPE_HINT_FAMILIES[hint],
        })),
      )}::text::jsonb) AS h(hint varchar, decision_types varchar[])
  )`;

/** What one statement settled, in the terms the runner reports. */
export type CitationResolutionCounts = {
  /** Rows the batch examined. Zero means the scan reached the end. */
  scanned: number;
  /** Rows linked to exactly one decision, whichever rule drew the edge. */
  resolved: number;
  /**
   * `resolved` split by the rule that decided each row. Total over the rule
   * list, so a rule added without a counter fails typecheck, and reported
   * apart so a rule that starts firing unexpectedly is visible in the walk's
   * telemetry rather than folded into the ordinary count.
   */
  resolvedByRule: Record<CitationResolutionRule, number>;
  /** Rows with no surviving candidate. A later decision can revive them. */
  unmatched: number;
  /** Rows with more than one surviving candidate; left unlinked on purpose. */
  ambiguous: number;
  /**
   * Unmatched rows that had a key-, time- and self-valid candidate in a
   * jurisdiction the citing jurisdiction does not declare it can reach.
   *
   * The measurement the cross-border question needs: whether Czech decisions
   * really do cite Slovak ones under the shared pre-1993 docket grammar is a
   * question about data, and this is the count that answers it without any
   * edge being written on a guess.
   */
  jurisdictionBlocked: number;
  /**
   * Rows whose citing decision belongs to a jurisdiction with no declared
   * resolution policy. They are passed over rather than resolved against a
   * default: a wrong link is unrecoverable, an unexamined row is not. Nonzero
   * here means the corpus holds a jurisdiction the registry does not, which is
   * a defect to fix in the declaration, not in the data.
   */
  undeclaredJurisdiction: number;
};

/**
 * Opaque position in the walk: the last `(citing_decision_id, id)` pair
 * examined. Keyset rather than offset because settled rows leave the
 * predicate, which would make an offset skip unexamined rows. Strict on the
 * pair rather than inclusive on the decision id alone, so a decision whose
 * citations straddle a batch boundary neither loses its tail nor re-serves the
 * rows a passed-over jurisdiction leaves behind.
 *
 * Not `SafeId`s — the pair addresses a position in a scan, never an entity.
 */
export type CitationResolutionCursor = {
  citingDecisionId: string;
  citationId: string;
};

export type CitationResolutionBatch = CitationResolutionCounts & {
  /** Where to continue; null when the batch reached the end of the walk. */
  cursor: CitationResolutionCursor | null;
};

export type ResolveCitationBatchOptions = {
  limit: number;
  /** Cursor from the previous batch; null starts at the beginning. */
  after: CitationResolutionCursor | null;
};

const toCount = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** The SQL column name a rule's counter is read from: `unique-key` → `by_rule_unique_key`. */
const ruleCountColumn = (rule: CitationResolutionRule): string =>
  `by_rule_${rule.replaceAll("-", "_")}`;

const EMPTY_COUNTS: CitationResolutionCounts = {
  scanned: 0,
  resolved: 0,
  resolvedByRule: countsByRule(() => 0),
  unmatched: 0,
  ambiguous: 0,
  jurisdictionBlocked: 0,
  undeclaredJurisdiction: 0,
};

/**
 * The declared reach of every jurisdiction as `(citing, allowed[])` rows.
 *
 * The whole map travels with the statement rather than one row's entry,
 * because a batch spans jurisdictions and each row picks up its own reach by
 * joining on its citing decision's country. Built per call: it is five rows of
 * constants, and caching it would only add a second place for the policy to be
 * stale.
 */
const policyCte = (): SQL =>
  sql`policy(citing_country, resolves_to) AS (
    SELECT p.citing_country, p.resolves_to
      FROM jsonb_to_recordset(${JSON.stringify(
        citationResolutionPolicyRows().map(({ jurisdiction, resolvesTo }) => ({
          citing_country: jurisdiction,
          resolves_to: resolvesTo,
        })),
      )}::text::jsonb) AS p(citing_country varchar, resolves_to varchar[])
  )`;

/**
 * The marked reach as `(citing, court country, holding)` rows: a citation whose
 * `cited_court_country` names the state reaches the corpus holding that
 * state's courts, within the holding's dates. A marker with no row reaches
 * nothing.
 */
const courtCountryReachCte = (): SQL =>
  sql`court_country_reach(citing_country, court_country, jurisdiction, decided_before) AS (
    SELECT r.citing_country, r.court_country, r.jurisdiction, r.decided_before
      FROM jsonb_to_recordset(${JSON.stringify(
        citationCourtCountryReachRows().map((reach) => ({
          citing_country: reach.citing,
          court_country: reach.courtCountry,
          jurisdiction: reach.jurisdiction,
          decided_before: reach.decidedBefore,
        })),
      )}::text::jsonb) AS r(
        citing_country varchar,
        court_country varchar,
        jurisdiction varchar,
        decided_before date
      )
  )`;

/**
 * Whether the batch row's citation may reach `holder`: an unmarked one
 * through the declared reach (`pol`), a marked one through its state's
 * holding (`cue`, null when the citing jurisdiction reads no such marker).
 * Never null, so its negation is the blocked set exactly.
 */
const reachesHolderSql = (holder: SQL): SQL => sql`coalesce(
    CASE
      WHEN b.cited_court_country IS NULL
        THEN ${holder}.country = ANY (pol.resolves_to)
      ELSE ${holder}.country = cue.jurisdiction
       AND (
             cue.decided_before IS NULL
          OR ${holder}.decision_date < cue.decided_before
           )
    END,
    false
  )`;

/** The identifier types a citation names one issued document by. */
const DOCUMENT_NUMBER_TYPES_SQL = sql`ARRAY[${sql.join(
  DECISION_DOCUMENT_NUMBER_TYPES.map((type) => sql`${type}`),
  sql`, `,
)}]::varchar[]`;

/**
 * The sources whose reference numbers name one document whatever its kind,
 * as each adapter declares (`referenceNumberScope`). A number numbered per
 * kind ("an order No. 13" beside "a decision No. 13") keeps the time rule.
 */
const ACROSS_KINDS_SOURCE_IDS_SQL = sql`(
  SELECT reference_source.id
    FROM ${caseLawSources} reference_source
   WHERE reference_source.adapter_key = ANY (ARRAY[${sql.join(
     ACROSS_KINDS_REFERENCE_NUMBER_ADAPTER_KEYS.map((key) => sql`${key}`),
     sql`, `,
   )}]::varchar[])
)`;

/** Whether `holder` comes from a source whose numbers name one document across kinds. */
const holderNumbersAcrossKindsSql = (holder: SQL): SQL =>
  sql`${holder}.source_id IN ${ACROSS_KINDS_SOURCE_IDS_SQL}`;

/**
 * Which holders a read takes by date. `not-after-citing` is the time rule:
 * holders not dated after the citing decision, undated ones included.
 * `document-number-after-citing` is what the time rule leaves out of a
 * document-number citation: its holders dated after the citing decision,
 * read only for `order-exempt-document-number`, and only from a source whose
 * numbers name one document across kinds. Nothing else is ever read past the
 * time rule, and the legacy case-number bridge never is.
 */
type HolderOrder = "not-after-citing" | "document-number-after-citing";

type CitationMatchingHoldersSqlOptions = {
  holder: SQL;
  citationKey: SQL;
  identifierType: SQL;
  normalizedIdentifierValue: SQL;
  citingDecisionId: SQL;
  citingDate: SQL;
  citingLanguage: SQL;
  jurisdictionPredicate: SQL;
  order: HolderOrder;
  limit: number;
};

const holderOrderSql = ({
  holder,
  identifierType,
  citingDate,
  order,
}: Pick<
  CitationMatchingHoldersSqlOptions,
  "holder" | "identifierType" | "citingDate" | "order"
>): SQL => {
  switch (order) {
    case "not-after-citing":
      return sql`(
             ${holder}.decision_date IS NULL
          OR ${citingDate} IS NULL
          OR ${citingDate} >= ${holder}.decision_date
           )`;
    case "document-number-after-citing":
      return sql`(
             ${identifierType} = ANY (${DOCUMENT_NUMBER_TYPES_SQL})
         AND ${citingDate} < ${holder}.decision_date
         AND ${holderNumbersAcrossKindsSql(holder)}
           )`;
    default: {
      order satisfies never;
      return panic(`Unhandled holder order: ${String(order)}`);
    }
  }
};

/**
 * The legacy case-number bridge: holders under `citation_key` that no
 * case-number identifier row covers yet. Time-ruled only, since a case
 * number is never a document number.
 */
const legacyCaseNumberHoldersSql = ({
  holder,
  citationKey,
  identifierType,
  citingDecisionId,
  citingDate,
  jurisdictionPredicate,
}: Pick<
  CitationMatchingHoldersSqlOptions,
  | "holder"
  | "citationKey"
  | "identifierType"
  | "citingDecisionId"
  | "citingDate"
  | "jurisdictionPredicate"
>): SQL => sql`
    UNION ALL
    SELECT ${holder}.id,
           ${holder}.court,
           ${holder}.decision_type,
           ${holder}.ecli,
           ${holder}.decision_date,
           ${holder}.language,
           ${holderSheetColumnsSql(holder)},
           ${languageGroupWorkKeySql({
             id: sql`${holder}.id`,
             languageGroupKey: sql`${holder}.language_group_key`,
           })} AS work_key
      FROM ${caseLawDecisions} ${holder}
     WHERE (${identifierType} IS NULL OR ${identifierType} = 'case-number')
       AND ${caseNumberKeysMatchSql(sql`${holder}.citation_key`, citationKey)}
       AND ${jurisdictionPredicate}
       AND ${holder}.id <> ${citingDecisionId}
       AND ${holderOrderSql({
         holder,
         identifierType,
         citingDate,
         order: "not-after-citing",
       })}
       AND NOT EXISTS (
         SELECT 1
         FROM ${caseLawDecisionIdentifiers} existing_identifier
         WHERE existing_identifier.decision_id = ${holder}.id
           AND existing_identifier.type = 'case-number'
           AND ${caseNumberKeysMatchSql(
             sql.raw("existing_identifier.normalized_value"),
             citationKey,
           )}
       )`;

/**
 * Holders of one citation identity through two independently indexed paths.
 *
 * Keeping the canonical-identifier and legacy case-number bridges as UNION
 * branches is load-bearing. Combining them with OR lets PostgreSQL choose a
 * corpus scan for each citation. The caller supplies only the jurisdiction
 * predicate and the date side, so allowed-candidate, blocked-candidate and
 * later-document diagnostics cannot drift into different identity matching
 * logic. The identity is the whole key either way: a document number matches
 * only the holder of that number, never a holder of a part of it.
 */
const citationMatchingHoldersSql = ({
  holder,
  citationKey,
  identifierType,
  normalizedIdentifierValue,
  citingDecisionId,
  citingDate,
  citingLanguage,
  jurisdictionPredicate,
  order,
  limit,
}: CitationMatchingHoldersSqlOptions): SQL => sql`
  SELECT DISTINCT ON (candidate.work_key)
         candidate.id,
         candidate.court,
         candidate.decision_type,
         candidate.ecli,
         candidate.decision_date,
         ${holderSheetColumnsSql(sql.raw("candidate"))}
  FROM (
    SELECT ${holder}.id,
           ${holder}.court,
           ${holder}.decision_type,
           ${holder}.ecli,
           ${holder}.decision_date,
           ${holder}.language,
           ${holderSheetColumnsSql(holder)},
           ${languageGroupWorkKeySql({
             id: sql`${holder}.id`,
             languageGroupKey: sql`${holder}.language_group_key`,
           })} AS work_key
      FROM ${caseLawDecisionIdentifiers} identifier
      JOIN ${caseLawDecisions} ${holder}
        ON ${holder}.id = identifier.decision_id
     WHERE ${identifierTypeReadSql({
       identifier: sql.raw("identifier"),
       holder,
       citationType: identifierType,
     })}
       AND ${caseNumberKeysMatchSql(
         sql.raw("identifier.normalized_value"),
         effectiveCitationIdentifierValueSql(
           normalizedIdentifierValue,
           citationKey,
         ),
       )}
       AND ${jurisdictionPredicate}
       AND ${holder}.id <> ${citingDecisionId}
       AND ${holderOrderSql({ holder, identifierType, citingDate, order })}
       ${
         order === "document-number-after-citing"
           ? sql`AND ${wholeDocumentNumberSql(
               sql.raw("identifier.normalized_value"),
               effectiveCitationIdentifierValueSql(
                 normalizedIdentifierValue,
                 citationKey,
               ),
             )}`
           : sql``
       }
    ${
      order === "not-after-citing"
        ? legacyCaseNumberHoldersSql({
            holder,
            citationKey,
            identifierType,
            citingDecisionId,
            citingDate,
            jurisdictionPredicate,
          })
        : sql``
    }
  ) candidate
  -- Language manifestations are one judgment, not competing decisions.
  -- Keep one representative per group and prefer the language of the citing
  -- judgment so an inline link opens the wording its reader can use directly.
  ORDER BY candidate.work_key,
           (candidate.language = ${citingLanguage}) DESC,
           candidate.language,
           candidate.id
  LIMIT ${limit}`;

/**
 * The doctrine as CTEs over a `batch` of citations: what each one's
 * candidates are and what the rules make of them, ending in `classified`.
 * `batch` supplies the citation's identity columns and its citing decision's
 * country, date and language.
 */
const classificationCtes = (batch: SQL): SQL => sql`
  ${policyCte()},
  ${courtCountryReachCte()},
  ${hintFamilyCte()},
  batch AS (${batch}),
  candidates AS (
    SELECT b.id,
           b.citing_decision_id,
           pol.resolves_to,
           m.n,
           m.sole_id,
           m.merits_id,
           m.hinted_id,
           m.court_id,
           m.sheet_id,
           m.date_id,
           j.blocked,
           -- No holder passed the time rule, and the citation named a whole
           -- document number: its later holders, counted to two. One is the
           -- document it names; two leave the row ambiguous.
           CASE WHEN m.n = 0 THEN later.n ELSE 0 END AS later_n,
           later.sole_id AS later_id,
           -- The text named the sheet the decision sits on, and exactly one
           -- candidate answers to it. The sheet is part of the decision's
           -- own published identity rather than a word about it, and it is
           -- asked before
           -- every hint. Bounded like the rules below: a count taken on a
           -- truncated candidate set is a guess.
           (
                 m.n > 1
             AND m.n < ${CITATION_CANDIDATE_SCAN_CAP}
             AND b.cited_sheet_number IS NOT NULL
             AND m.sheet_n = 1
           ) AS sheet_matched,
           -- The sentence dated the decision and exactly one candidate
           -- carries that date. Read after the sheet, which is the more
           -- specific of the two.
           (
                 m.n > 1
             AND m.n < ${CITATION_CANDIDATE_SCAN_CAP}
             AND b.cited_decision_date IS NOT NULL
             AND m.date_n = 1
           ) AS date_matched,
           -- The sheet or the date named several candidates, so it narrowed
           -- the file without naming a decision in it. Every rule below
           -- reads a word rather than an identity, and a word that picks a
           -- candidate the date excluded contradicts the citing court: two
           -- decisions of one file issued on one day, one of them a nález,
           -- would otherwise take the link on the one-file rule although the
           -- text dated the citation to neither. The same withholding the
           -- type hint already gets when it names several holders.
           (m.sheet_n > 1 OR m.date_n > 1) AS identity_contradicted,
           -- The text said which decision it meant, and exactly one
           -- candidate is of that type: the link goes there, whatever the
           -- rest of the file looks like. Bounded like the one-file rule,
           -- and for the same reason: a type counted on a truncated set may
           -- have a second holder the scan never reached.
           (
                 m.n > 1
             AND m.n < ${CITATION_CANDIDATE_SCAN_CAP}
             AND m.hinted_n = 1
           ) AS hinted,
           -- The text said which court decided, and exactly one candidate
           -- sits there: regional courts number files independently, so
           -- the court is what makes such a docket number a name. Same
           -- bound as the type rule, and a type hint that already singled
           -- out a holder takes precedence, since it is the more specific
           -- word.
           (
                 m.n > 1
             AND m.n < ${CITATION_CANDIDATE_SCAN_CAP}
             AND m.hinted_n <> 1
             AND m.court_n = 1
           ) AS court_hinted,
           -- The one-file rule, as a predicate over the bounded candidate
           -- set: one court, exactly one merits decision, every other
           -- candidate a procedural order. The strict upper bound is load
           -- bearing: at the cap the set may be truncated, and a rule judged
           -- on a partial set is a guess. A hint that names several holders
           -- withholds the rule too: the text said "usnesení", so linking
           -- the nález would contradict it. A hint naming none is a word
           -- the corpus cannot use and the structural rule still applies.
           (
                 m.n > 1
             AND m.n < ${CITATION_CANDIDATE_SCAN_CAP}
             AND m.hinted_n <= 1
             AND m.courts = 1
             AND m.merits_n = 1
             AND m.procedural_n = m.n - 1
           ) AS one_file
      FROM batch b
      LEFT JOIN policy pol ON pol.citing_country = b.citing_country
      LEFT JOIN court_country_reach cue
        ON cue.citing_country = b.citing_country
       AND cue.court_country = b.cited_court_country
      LEFT JOIN hint_family hf ON hf.hint = b.cited_decision_type_hint
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS n,
               (array_agg(k.id))[1] AS sole_id,
               count(DISTINCT k.court)::int AS courts,
               count(*) FILTER (
                 WHERE ${decisionTypeKeySql(sql.raw("k"))} = ANY (hf.decision_types)
               )::int AS hinted_n,
               (array_agg(k.id) FILTER (
                 WHERE ${decisionTypeKeySql(sql.raw("k"))} = ANY (hf.decision_types)
               ))[1] AS hinted_id,
               count(*) FILTER (
                 WHERE b.cited_court_hint IS NOT NULL
                   AND ${courtNameKeySql(sql.raw("k.court"))}
                     = ${courtNameKeySql(sql.raw("b.cited_court_hint"))}
               )::int AS court_n,
               (array_agg(k.id) FILTER (
                 WHERE b.cited_court_hint IS NOT NULL
                   AND ${courtNameKeySql(sql.raw("k.court"))}
                     = ${courtNameKeySql(sql.raw("b.cited_court_hint"))}
               ))[1] AS court_id,
               count(*) FILTER (WHERE k.answers_sheet)::int AS sheet_n,
               (array_agg(k.id) FILTER (WHERE k.answers_sheet))[1] AS sheet_id,
               count(*) FILTER (
                 WHERE b.cited_decision_date IS NOT NULL
                   AND k.decision_date = b.cited_decision_date
               )::int AS date_n,
               (array_agg(k.id) FILTER (
                 WHERE b.cited_decision_date IS NOT NULL
                   AND k.decision_date = b.cited_decision_date
               ))[1] AS date_id,
               count(*) FILTER (
                 WHERE ${decisionTypeKeySql(sql.raw("k"))} = ANY (${decisionTypeArray(MERITS_DECISION_TYPES)})
               )::int AS merits_n,
               (array_agg(k.id) FILTER (
                 WHERE ${decisionTypeKeySql(sql.raw("k"))} = ANY (${decisionTypeArray(MERITS_DECISION_TYPES)})
               ))[1] AS merits_id,
               count(*) FILTER (
                 WHERE ${decisionTypeKeySql(sql.raw("k"))} = ANY (${decisionTypeArray(PROCEDURAL_DECISION_TYPES)})
               )::int AS procedural_n
          FROM (
            -- Read once per candidate rather than once per aggregate.
            SELECT holder.*,
                   ${holderAnswersSheetSql({
                     holder: sql.raw("holder"),
                     sheetNumber: sql.raw("b.cited_sheet_number"),
                     familyKey: sql.raw("b.citation_key"),
                   })} AS answers_sheet
              FROM (
            ${citationMatchingHoldersSql({
              holder: sql.raw("cited"),
              citationKey: sql.raw("b.citation_key"),
              identifierType: sql.raw("b.identifier_type"),
              normalizedIdentifierValue: sql.raw(
                "b.normalized_identifier_value",
              ),
              citingDecisionId: sql.raw("b.citing_decision_id"),
              citingDate: sql.raw("b.citing_date"),
              citingLanguage: sql.raw("b.citing_language"),
              jurisdictionPredicate: reachesHolderSql(sql.raw("cited")),
              order: "not-after-citing",
              limit: CITATION_CANDIDATE_SCAN_CAP,
            })}
              ) holder
          ) k
      ) m ON true
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS n,
               (array_agg(later_holder.id))[1] AS sole_id
          FROM (
            ${citationMatchingHoldersSql({
              holder: sql.raw("later_cited"),
              citationKey: sql.raw("b.citation_key"),
              identifierType: sql.raw("b.identifier_type"),
              normalizedIdentifierValue: sql.raw(
                "b.normalized_identifier_value",
              ),
              citingDecisionId: sql.raw("b.citing_decision_id"),
              citingDate: sql.raw("b.citing_date"),
              citingLanguage: sql.raw("b.citing_language"),
              jurisdictionPredicate: reachesHolderSql(sql.raw("later_cited")),
              order: "document-number-after-citing",
              limit: 2,
            })}
          ) later_holder
         -- Read only for a document number no holder answers by date.
         WHERE m.n = 0
           AND b.identifier_type = ANY (${DOCUMENT_NUMBER_TYPES_SQL})
      ) later ON true
      LEFT JOIN LATERAL (
        SELECT 1 AS blocked
          FROM (
            ${citationMatchingHoldersSql({
              holder: sql.raw("other"),
              citationKey: sql.raw("b.citation_key"),
              identifierType: sql.raw("b.identifier_type"),
              normalizedIdentifierValue: sql.raw(
                "b.normalized_identifier_value",
              ),
              citingDecisionId: sql.raw("b.citing_decision_id"),
              citingDate: sql.raw("b.citing_date"),
              citingLanguage: sql.raw("b.citing_language"),
              jurisdictionPredicate: sql`NOT ${reachesHolderSql(sql.raw("other"))}`,
              order: "not-after-citing",
              limit: 1,
            })}
          ) blocked_candidate
      ) j ON true
  ),
  classified AS (
    -- Target and status come from one CASE chain each, in the same order, so
    -- a resolved row always carries its target and an unresolved one never
    -- carries a stale target from an earlier attempt.
    SELECT c.id,
           c.citing_decision_id,
           c.resolves_to,
           c.blocked,
           CASE
             WHEN c.n = 1 THEN c.sole_id
             WHEN c.later_n = 1 THEN c.later_id
             WHEN c.sheet_matched THEN c.sheet_id
             WHEN c.date_matched THEN c.date_id
             WHEN c.identity_contradicted THEN NULL
             WHEN c.hinted THEN c.hinted_id
             WHEN c.court_hinted THEN c.court_id
             WHEN c.one_file THEN c.merits_id
           END AS decision_id,
           -- The rule is the same chain a third time: a resolved row names
           -- the arm that drew its edge, an unresolved row names none.
           CASE
             WHEN c.n = 1 THEN ${CITATION_RESOLUTION_RULE.UNIQUE_KEY}::text
             WHEN c.later_n = 1
               THEN ${CITATION_RESOLUTION_RULE.ORDER_EXEMPT_DOCUMENT_NUMBER}::text
             WHEN c.sheet_matched
               THEN ${CITATION_RESOLUTION_RULE.SHEET_NUMBER}::text
             WHEN c.date_matched
               THEN ${CITATION_RESOLUTION_RULE.DECISION_DATE}::text
             WHEN c.identity_contradicted THEN NULL
             WHEN c.hinted THEN ${CITATION_RESOLUTION_RULE.TYPE_HINT}::text
             WHEN c.court_hinted
               THEN ${CITATION_RESOLUTION_RULE.COURT_HINT}::text
             WHEN c.one_file
               THEN ${CITATION_RESOLUTION_RULE.ONE_FILE_MERITS}::text
           END AS rule_id,
           CASE
             WHEN c.n = 1 OR c.later_n = 1 OR c.sheet_matched OR c.date_matched
               THEN ${CITATION_RESOLUTION_STATUS.RESOLVED}::text
             WHEN c.identity_contradicted
               THEN ${CITATION_RESOLUTION_STATUS.AMBIGUOUS}::text
             WHEN c.hinted OR c.court_hinted OR c.one_file
               THEN ${CITATION_RESOLUTION_STATUS.RESOLVED}::text
             WHEN c.n > 1 OR c.later_n > 1
               THEN ${CITATION_RESOLUTION_STATUS.AMBIGUOUS}::text
             ELSE ${CITATION_RESOLUTION_STATUS.UNMATCHED}::text
           END AS status
      FROM candidates c
  )`;

/**
 * The one statement. `selection` names which pending rows this call settles;
 * everything after it is the doctrine, shared so the walk, the ingest-time
 * pass and the classification of rows about to be written cannot drift into
 * different definitions of an honest link.
 *
 * `cited_decision_id` is written from the same CASE that writes the status, so
 * a resolved row carries its target and one answered unresolved carries none;
 * a `pending` row may still hold the target it had before it was reopened.
 */
const resolutionStatement = (selection: SQL): SQL => sql`
  WITH ${classificationCtes(sql`
    SELECT c.id,
           c.citation_key,
           c.identifier_type,
           c.normalized_identifier_value,
           c.citing_decision_id,
           c.cited_decision_type_hint,
           c.cited_court_hint,
           c.cited_court_country,
           c.cited_sheet_number,
           c.cited_decision_date,
           citing.country AS citing_country,
           citing.decision_date AS citing_date,
           citing.language AS citing_language
      FROM ${caseLawCitations} c
      JOIN ${caseLawDecisions} citing ON citing.id = c.citing_decision_id
     WHERE ${unsettledCitationSql({
       resolutionStatus: sql.raw("c.resolution_status"),
       citedDecisionId: sql.raw("c.cited_decision_id"),
       citationKey: sql.raw("c.citation_key"),
     })}
       ${selection}
  `)},
  updated AS (
    UPDATE ${caseLawCitations} target
       SET cited_decision_id = cls.decision_id,
           resolution_status = cls.status,
           resolution_rule_id = cls.rule_id,
           resolution_attempted_at = now()
      FROM classified cls
     WHERE target.id = cls.id
       AND cls.resolves_to IS NOT NULL
    RETURNING target.resolution_status AS status,
              target.resolution_rule_id AS rule_id,
              cls.blocked
  )
  SELECT (SELECT count(*)::int FROM batch) AS scanned,
         (SELECT count(*)::int FROM classified WHERE resolves_to IS NULL)
           AS undeclared_jurisdiction,
         (SELECT citing_decision_id::text
            FROM batch ORDER BY citing_decision_id DESC, id DESC LIMIT 1)
           AS last_citing_decision_id,
         (SELECT id::text
            FROM batch ORDER BY citing_decision_id DESC, id DESC LIMIT 1)
           AS last_citation_id,
         count(*) FILTER (
           WHERE u.status = ${CITATION_RESOLUTION_STATUS.RESOLVED}
         )::int AS resolved,
         ${sql.join(
           CITATION_RESOLUTION_RULES.map(
             (rule) =>
               sql`count(*) FILTER (
                 WHERE u.status = ${CITATION_RESOLUTION_STATUS.RESOLVED}
                   AND u.rule_id = ${rule}
               )::int AS ${sql.raw(ruleCountColumn(rule))}`,
           ),
           sql`, `,
         )},
         count(*) FILTER (
           WHERE u.status = ${CITATION_RESOLUTION_STATUS.UNMATCHED}
         )::int AS unmatched,
         count(*) FILTER (
           WHERE u.status = ${CITATION_RESOLUTION_STATUS.AMBIGUOUS}
         )::int AS ambiguous,
         count(*) FILTER (
           WHERE u.status = ${CITATION_RESOLUTION_STATUS.UNMATCHED}
             AND u.blocked IS NOT NULL
         )::int AS jurisdiction_blocked
    FROM updated u
`;

const countsOf = (row: Record<string, unknown>): CitationResolutionCounts => ({
  scanned: toCount(row["scanned"]),
  resolved: toCount(row["resolved"]),
  resolvedByRule: countsByRule((rule) => toCount(row[ruleCountColumn(rule)])),
  unmatched: toCount(row["unmatched"]),
  ambiguous: toCount(row["ambiguous"]),
  jurisdictionBlocked: toCount(row["jurisdiction_blocked"]),
  undeclaredJurisdiction: toCount(row["undeclared_jurisdiction"]),
});

/**
 * Settle one bounded slice of the pending set, walking by citing decision.
 *
 * The batch is ordered and limited inside the statement, so the number of
 * candidate lookups is `limit`, whatever the corpus holds.
 */
const resolveCitationBatchIn = async (
  tx: ExclusiveCitationGraphTransaction,
  { limit, after }: ResolveCitationBatchOptions,
): Promise<CitationResolutionBatch> => {
  // audit: skip — derived citation graph, not a user action
  const result: unknown = await tx.execute(
    resolutionStatement(sql`
      ${
        after === null
          ? sql``
          : sql`AND (c.citing_decision_id, c.id) > (${after.citingDecisionId}::uuid, ${after.citationId}::uuid)`
      }
      ORDER BY c.citing_decision_id, c.id
      LIMIT ${limit}
    `),
  );

  const row = executedRows(result).at(0);
  if (!isRecord(row)) {
    return { ...EMPTY_COUNTS, cursor: null };
  }
  const citingDecisionId = row["last_citing_decision_id"];
  const citationId = row["last_citation_id"];
  return {
    ...countsOf(row),
    cursor:
      typeof citingDecisionId === "string" && typeof citationId === "string"
        ? { citingDecisionId, citationId }
        : null,
  };
};

/**
 * Settle one batch from an explicit position, waiting for the walk rather than
 * skipping it.
 *
 * Graph mutations require a transaction admitted by the graph owner. The
 * daemon uses `tryResolveCitationBatch`, which waits a bounded time in the
 * lock queue and then declines: a graph held that long is a reason to come
 * back later.
 */
export const resolveCitationBatch = async (
  scopedDb: ScopedDb,
  options: ResolveCitationBatchOptions,
): Promise<CitationResolutionBatch> =>
  await runExclusiveCitationGraphTransaction(
    scopedDb,
    async (tx) => await resolveCitationBatchIn(tx, options),
  );

/**
 * Settle one batch, or report that the graph stayed held past the walk's wait.
 *
 * The lock, the cursor read, the batch and the cursor write are one
 * transaction, and that is the whole point. Overlapping processes are the
 * normal case during a rolling deployment; with the position read and written
 * outside the lock, two replicas can persist out of order, or one that found
 * the walk held can overwrite the holder's new position with the value it
 * loaded at start-up. Neither loses work — the walk wraps, and settled rows
 * leave the predicate — but both make a restart resume somewhere arbitrary.
 * Holding the lock across the read-modify-write removes the race rather than
 * documenting it.
 *
 * A batch that finds nothing writes the wrap back to the beginning, so a task
 * that stops right after draining does not resume at the far end of a queue
 * that has since been refilled behind it.
 */
export const tryResolveCitationBatch = async (
  scopedDb: ScopedDb,
  { limit }: { limit: number },
): Promise<CitationResolutionBatch | null> => {
  const arrivals = await drainArrivalsBeforeWalk(scopedDb, limit);
  const batch = await queueCitationGraphTransaction(scopedDb, async (tx) => {
    const after = await readCitationResolutionCursor(tx);
    const walked = await resolveCitationBatchIn(tx, { limit, after });
    await writeCitationResolutionCursor(
      tx,
      walked.scanned === 0 ? null : walked.cursor,
    );
    return walked;
  });
  return batch === null || arrivals === null
    ? batch
    : { ...addCitationCounts(batch, arrivals), cursor: batch.cursor };
};

/**
 * Arrivals a write's own drain left behind (it failed, or the page queued
 * more than one drain takes), taken before each batch so no arrival waits on
 * a later decision write to be reopened. Bounded by the batch.
 *
 * In a transaction of its own: a drain that fails rolls back whole, leaving
 * its arrivals queued, and is reported every turn it fails, while the walk
 * goes on settling the rest of the corpus. A held graph skips it this turn.
 */
const drainArrivalsBeforeWalk = async (
  scopedDb: ScopedDb,
  limit: number,
): Promise<CitationResolutionCounts | null> => {
  const drained = await tryDrainArrivals(scopedDb, limit);
  if (Result.isOk(drained)) {
    return drained.value?.settled ?? null;
  }
  await reportWalkDrainFailure(drained.error);
  // One arrival whose reopen keeps failing must not hold every arrival
  // behind it: they are taken one at a time instead, and one that fails
  // goes to the back of the queue to be tried again later.
  return await drainArrivalsOneByOne(scopedDb, limit, null);
};

const tryDrainArrivals = async (scopedDb: ScopedDb, limit: number) =>
  await Result.tryPromise({
    try: async () =>
      await queueCitationGraphTransaction(
        scopedDb,
        async (tx) =>
          await drainCitationArrivalsIn(tx, { limit, settleCeiling: limit }),
      ),
    catch: (cause) => cause,
  });

const drainArrivalsOneByOne = async (
  scopedDb: ScopedDb,
  remaining: number,
  settled: CitationResolutionCounts | null,
): Promise<CitationResolutionCounts | null> => {
  if (remaining === 0) {
    return settled;
  }
  const one = await tryDrainArrivals(scopedDb, 1);
  if (Result.isOk(one)) {
    // A held graph or an empty queue ends the turn's drain.
    if (one.value === null || one.value.drained === 0) {
      return settled;
    }
    const counts = one.value.settled;
    return await drainArrivalsOneByOne(
      scopedDb,
      remaining - 1,
      counts === null || settled === null
        ? (counts ?? settled)
        : addCitationCounts(settled, counts),
    );
  }
  await reportWalkDrainFailure(one.error);
  const moved = await Result.tryPromise({
    try: async () =>
      await queueCitationGraphTransaction(scopedDb, requeueOldestArrival),
    catch: (cause) => cause,
  });
  if (Result.isError(moved)) {
    await reportWalkDrainFailure(moved.error);
    return settled;
  }
  return moved.value === true
    ? await drainArrivalsOneByOne(scopedDb, remaining - 1, settled)
    : settled;
};

/**
 * Move the oldest queued arrival to the back of the queue, unchanged: a
 * reopen answers the corpus as it stands when it runs, so the order in which
 * arrivals are taken does not change what they reopen.
 */
const requeueOldestArrival = async (
  tx: ExclusiveCitationGraphTransaction,
): Promise<boolean> => {
  // audit: skip — derived public case-law citation queue, not a user action
  const result: unknown = await tx.execute(sql`
    WITH moved AS (
      DELETE FROM ${caseLawCitationArrivals}
       WHERE id = (
         SELECT id FROM ${caseLawCitationArrivals} ORDER BY id LIMIT 1
       )
      RETURNING decision_id, identifier_type, match_key, jurisdiction,
                decision_date
    )
    INSERT INTO ${caseLawCitationArrivals} (
      decision_id, identifier_type, match_key, jurisdiction, decision_date
    )
    SELECT decision_id, identifier_type, match_key, jurisdiction, decision_date
      FROM moved
    RETURNING id
  `);
  return executedRows(result).length > 0;
};

const reportWalkDrainFailure = async (failure: unknown): Promise<void> => {
  // Loaded only to report: both read the runtime environment, and migrations,
  // which run without it, load this module.
  const [{ logger }, { captureError }] = await Promise.all([
    import("@/api/lib/observability/logger"),
    import("@/api/lib/analytics/capture"),
  ]);
  logger.error(
    "case_law.citation_arrivals.walk_drain_failed",
    sanitizeErrorAttributesForOutput({
      ...errorSystemFields(failure),
      ...pgErrorFields(failure),
    }),
  );
  captureError(
    failure,
    handlerErrorContext("citationResolution.walk.citation_arrivals"),
  );
};

const addCitationCounts = (
  a: CitationResolutionCounts,
  b: CitationResolutionCounts,
): CitationResolutionCounts => ({
  scanned: a.scanned + b.scanned,
  resolved: a.resolved + b.resolved,
  resolvedByRule: countsByRule(
    (rule) => a.resolvedByRule[rule] + b.resolvedByRule[rule],
  ),
  unmatched: a.unmatched + b.unmatched,
  ambiguous: a.ambiguous + b.ambiguous,
  jurisdictionBlocked: a.jurisdictionBlocked + b.jurisdictionBlocked,
  undeclaredJurisdiction: a.undeclaredJurisdiction + b.undeclaredJurisdiction,
});

/**
 * Read the persisted position. Inside the walk's transaction, never on its
 * own: a position read outside the lock is a position another replica may
 * already have moved.
 */
const readCitationResolutionCursor = async (
  tx: CitationResolutionTx,
): Promise<CitationResolutionCursor | null> => {
  const result: unknown = await tx.execute(sql`
    SELECT cursor_citing_decision_id::text AS citing_decision_id,
           cursor_citation_id::text AS citation_id
      FROM ${caseLawCitationResolutionProgress}
     WHERE scope = ${CITATION_RESOLUTION_SCOPE.GLOBAL}
  `);
  const row = executedRows(result).at(0);
  if (!isRecord(row)) {
    return null;
  }
  const citingDecisionId = row["citing_decision_id"];
  const citationId = row["citation_id"];
  // The pair is enforced whole by a check constraint; both are read anyway
  // because a half-cursor would silently restart the walk mid-corpus.
  return typeof citingDecisionId === "string" && typeof citationId === "string"
    ? { citingDecisionId, citationId }
    : null;
};

const writeCitationResolutionCursor = async (
  tx: ExclusiveCitationGraphTransaction,
  cursor: CitationResolutionCursor | null,
): Promise<void> => {
  // Written as SQL rather than through the query builder: the cursor travels
  // as opaque text because it addresses a position in a scan, and the columns
  // are branded ids. Re-branding here would claim an entity identity the walk
  // never established; the database's own `::uuid` cast is the check that
  // matters, and it rejects anything that is not one.
  // audit: skip — background walk bookkeeping, not a user action
  await tx.execute(sql`
    INSERT INTO ${caseLawCitationResolutionProgress}
      (scope, cursor_citing_decision_id, cursor_citation_id, updated_at)
    VALUES (
      ${CITATION_RESOLUTION_SCOPE.GLOBAL},
      ${cursor?.citingDecisionId ?? null}::uuid,
      ${cursor?.citationId ?? null}::uuid,
      now()
    )
    ON CONFLICT (scope) DO UPDATE
      SET cursor_citing_decision_id = EXCLUDED.cursor_citing_decision_id,
          cursor_citation_id = EXCLUDED.cursor_citation_id,
          updated_at = EXCLUDED.updated_at
  `);
};

/** Settle the unsettled citations a write names, inside that write. */
const settleSelectedCitations = async (
  tx: CitationGraphTransaction,
  selection: SQL,
): Promise<CitationResolutionCounts> => {
  // audit: skip — derived citation graph, not a user action
  const result: unknown = await tx.execute(resolutionStatement(selection));
  const row = executedRows(result).at(0);
  return isRecord(row) ? countsOf(row) : EMPTY_COUNTS;
};

/**
 * Settle the citations of one decision, in the transaction that just wrote
 * them.
 *
 * The pipeline already holds the citing decision's jurisdiction and date, and
 * the rows are in cache; resolving here costs one indexed lookup per citation
 * against the S3 fetch and parse the same page already paid for. Without it
 * every newly ingested citation waits for the standing walk to come round,
 * which on a corpus this size is the difference between a citator that is
 * current and one that trails the crawl.
 *
 * Bounded by the decision's own citation count, which the extractor caps.
 */
export const resolveCitationsForDecision = async (
  tx: CitationGraphTransaction,
  decisionId: SafeId<"caseLawDecision">,
): Promise<CitationResolutionCounts> =>
  await settleSelectedCitations(
    tx,
    sql`AND c.citing_decision_id = ${decisionId}::uuid`,
  );

/** A citation about to be written, in the columns classification reads. */
export type UnwrittenCitation = {
  id: SafeId<"caseLawCitation">;
  citationKey: string | null;
  identifierType: string | null;
  normalizedIdentifierValue: string | null;
  citedDecisionTypeHint: string | null;
  citedCourtHint: string | null;
  citedCourtCountry: CitationCourtCountry | null;
  citedSheetNumber: string | null;
  citedDecisionDate: string | null;
};

/** What the resolver decides for a citation, to be written with the row. */
export type CitationResolution = {
  citedDecisionId: SafeId<"caseLawDecision"> | null;
  resolutionStatus: CitationResolutionStatus;
  resolutionRuleId: CitationResolutionRule | null;
};

const isCitationResolutionStatus = (
  value: unknown,
): value is CitationResolutionStatus =>
  typeof value === "string" &&
  CITATION_RESOLUTION_STATUSES.some((status) => status === value);

const isCitationResolutionRule = (
  value: unknown,
): value is CitationResolutionRule =>
  typeof value === "string" &&
  CITATION_RESOLUTION_RULES.some((rule) => rule === value);

/**
 * Settle citations before they are written, so each row is inserted with its
 * outcome instead of inserted pending and then updated.
 *
 * The same doctrine as the walk, over the rows in hand rather than rows read
 * back: matching reads only the decision graph, never the citation table, so
 * a row's absence from it changes nothing. The citing decision must already
 * be written in this transaction; its country, date and language are read
 * from it exactly as the walk reads them.
 *
 * A row the map leaves out is written pending, as the walk would have left
 * it: its key does not canonicalize, or its citing jurisdiction declares no
 * resolution policy.
 */
export const classifyCitationsBeforeWrite = async (
  tx: CitationGraphTransaction,
  {
    citingDecisionId,
    citations,
  }: {
    citingDecisionId: SafeId<"caseLawDecision">;
    citations: readonly UnwrittenCitation[];
  },
): Promise<Map<string, CitationResolution>> => {
  const resolvable = citations.filter(
    (citation) => citation.citationKey !== null,
  );
  if (resolvable.length === 0) {
    return new Map();
  }
  // One jsonb parameter rather than a VALUES list, so the statement's text is
  // the same whatever the decision's citation count and one prepared plan
  // serves every call.
  const rows = JSON.stringify(
    resolvable.map((citation) => ({
      id: citation.id,
      citation_key: citation.citationKey,
      identifier_type: citation.identifierType,
      normalized_identifier_value: citation.normalizedIdentifierValue,
      cited_decision_type_hint: citation.citedDecisionTypeHint,
      cited_court_hint: citation.citedCourtHint,
      cited_court_country: citation.citedCourtCountry,
      cited_sheet_number: citation.citedSheetNumber,
      cited_decision_date: citation.citedDecisionDate,
    })),
  );
  const result: unknown = await tx.execute(sql`
    WITH ${classificationCtes(sql`
      SELECT c.id,
             c.citation_key,
             c.identifier_type,
             c.normalized_identifier_value,
             citing.id AS citing_decision_id,
             c.cited_decision_type_hint,
             c.cited_court_hint,
             c.cited_court_country,
             c.cited_sheet_number,
             c.cited_decision_date,
             citing.country AS citing_country,
             citing.decision_date AS citing_date,
             citing.language AS citing_language
        FROM jsonb_to_recordset(${rows}::text::jsonb) AS c(
               id uuid,
               citation_key varchar,
               identifier_type varchar,
               normalized_identifier_value varchar,
               cited_decision_type_hint varchar,
               cited_court_hint varchar,
               cited_court_country varchar,
               cited_sheet_number varchar,
               cited_decision_date date
             )
        JOIN ${caseLawDecisions} citing ON citing.id = ${citingDecisionId}::uuid
    `)}
    SELECT cls.id::text AS id,
           cls.decision_id::text AS decision_id,
           cls.rule_id,
           cls.status
      FROM classified cls
     WHERE cls.resolves_to IS NOT NULL
  `);
  const resolutions = new Map<string, CitationResolution>();
  for (const row of executedRows(result)) {
    if (!isRecord(row) || typeof row["id"] !== "string") {
      return panic("citation classification returned a row without an id");
    }
    const status = row["status"];
    if (!isCitationResolutionStatus(status)) {
      return panic(`citation classification returned status ${String(status)}`);
    }
    const ruleId = row["rule_id"];
    const decisionId = row["decision_id"];
    resolutions.set(row["id"], {
      citedDecisionId:
        typeof decisionId === "string"
          ? brandPersistedCaseLawDecisionId(decisionId)
          : null,
      resolutionStatus: status,
      resolutionRuleId: isCitationResolutionRule(ruleId) ? ruleId : null,
    });
  }
  return resolutions;
};

const NOTHING_REOPENED: ReopenedCitations = {
  reopened: 0,
  citationIds: [],
  queuedHosts: 0,
};

/**
 * The reopen statements' last SELECT: how many rows `reopened` holds, and a
 * bounded handful of their ids. `reopened` is a relation of `id`.
 */
const reopenedSelectSql = (
  reopened: SQL,
  cap: number = CITATION_ARRIVAL_SETTLE_CAP,
): SQL => sql`
  SELECT (SELECT count(*)::int FROM (${reopened}) counted) AS reopened,
         (SELECT array_agg(picked.id::text)
            FROM (
              SELECT every.id
                FROM (${reopened}) every
               LIMIT ${cap}
            ) picked) AS ids`;

const reopenedOf = (result: unknown): ReopenedCitations => {
  const row = executedRows(result).at(0);
  if (!isRecord(row)) {
    return NOTHING_REOPENED;
  }
  const ids: unknown = row["ids"];
  return {
    reopened: toCount(row["reopened"]),
    citationIds: Array.isArray(ids)
      ? ids.flatMap((id: unknown) =>
          typeof id === "string" ? [brandPersistedCaseLawCitationId(id)] : [],
        )
      : [],
    // Key and citing-side reopens queue no host: what they leave past the
    // cap stays pending for the resolution walk.
    queuedHosts: 0,
  };
};

/**
 * Answer the citations a decision write just reopened, in that write.
 *
 * Call it once the write has stored everything the candidate join reads of
 * its decision: the row and its identifiers. The doctrine is the walk's own
 * statement, so a row settled here gets the outcome the walk would have given
 * it, only now. Rows past the cap, and rows of a citing jurisdiction with no
 * declared reach, stay pending for the walk.
 */
export const settleReopenedCitations = async (
  tx: CitationGraphTransaction,
  reopened: readonly ReopenedCitations[],
  cap: number = CITATION_ARRIVAL_SETTLE_CAP,
): Promise<CitationResolutionCounts> => {
  const ids = [
    ...new Set(reopened.flatMap(({ citationIds }) => citationIds)),
  ].slice(0, cap);
  if (ids.length === 0) {
    return EMPTY_COUNTS;
  }
  // One jsonb parameter, so the statement's text is the same whatever the
  // number of rows and one prepared plan serves every write.
  return await settleSelectedCitations(
    tx,
    sql`
      AND c.id = ANY (ARRAY(
        SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb)::uuid
      ))
    `,
  );
};

/**
 * A citation's citing country and court-country marker as one token, the form
 * `courtCountryCuesAdmitting` lists. Null when the text named no state.
 */
const courtCountryCueSql = ({
  citingCountry,
  courtCountry,
}: {
  citingCountry: SQL;
  courtCountry: SQL;
}): SQL => sql`(${citingCountry} || ':' || ${courtCountry})`;

type CourtCountryCuesAdmittingOptions = {
  jurisdiction: CaseLawJurisdiction;
  decisionDate: string | null;
};

/**
 * The `citing:state` tokens of marked citations that reach a decision of
 * `jurisdiction` dated `decisionDate`: the marked citations an arriving
 * decision can answer.
 */
const courtCountryCuesAdmitting = ({
  jurisdiction,
  decisionDate,
}: CourtCountryCuesAdmittingOptions): string[] =>
  citationCourtCountryReachRows().flatMap((reach) =>
    reach.jurisdiction === jurisdiction && heldWithin(reach, decisionDate)
      ? [`${reach.citing}:${reach.courtCountry}`]
      : [],
  );

export type ReopenCitationsForKeyOptions = {
  /** The key the arriving decision canonicalizes to. */
  citationKey: string;
  /** The arriving decision, excluded from its own re-adjudication. */
  decisionId: SafeId<"caseLawDecision">;
  /** Its jurisdiction, which decides whose citations it can newly answer. */
  jurisdiction: CaseLawJurisdiction;
  /** Its date; a citation older than the decision was never about it. */
  decisionDate: string | null;
};

/**
 * Put back for another attempt every citation a newly stored decision changes
 * the answer for.
 *
 * Both directions matter, and only one of them is obvious. A decision arriving
 * under a key that nothing matched turns `unmatched` rows into resolvable ones
 * — that is the citator catching up with the crawl. The other direction is the
 * one that quietly rots a graph: a second decision under a key that already had
 * exactly one holder makes every edge drawn to the first one ambiguous, and an
 * edge that was honest when it was written is not honest now. Leaving it is a
 * wrong number in the authority ranking that nothing ever revisits.
 *
 * Both are bounded. The first is driven by the partial index on unmatched
 * keys; the second reaches only citations already pointing at a decision that
 * shares the arriving key, through the cited-decision index.
 *
 * Reopening rather than re-deciding on the spot is deliberate: the resolver
 * owns what an honest link is, and this only decides which rows must be asked
 * again. The ambiguity tier reopens the same way.
 */
export const reopenCitationsForDecisionKey = async (
  tx: CitationGraphTransaction,
  {
    citationKey,
    decisionId,
    jurisdiction,
    decisionDate,
  }: ReopenCitationsForKeyOptions,
): Promise<number> => {
  const reachedFrom = sql`(
    SELECT pol.citing_country
      FROM jsonb_to_recordset(${JSON.stringify(
        citationResolutionPolicyRows().map(
          ({ jurisdiction: citing, resolvesTo }) => ({
            citing_country: citing,
            resolves_to: resolvesTo,
          }),
        ),
      )}::text::jsonb) AS pol(citing_country varchar, resolves_to varchar[])
     WHERE ${jurisdiction}::varchar = ANY (pol.resolves_to)
  )`;

  // A citation is only affected if it can reach the arriving decision (an
  // unmarked one through its jurisdiction's declared reach, a marked one
  // through its state's holding), and if the decision is not newer than it.
  const affects = sql`
    (
         (c.cited_court_country IS NULL AND citing.country IN ${reachedFrom})
      OR ${courtCountryCueSql({ citingCountry: sql.raw("citing.country"), courtCountry: sql.raw("c.cited_court_country") })}
           = ANY (ARRAY(
               SELECT jsonb_array_elements_text(${JSON.stringify(
                 courtCountryCuesAdmitting({ jurisdiction, decisionDate }),
               )}::text::jsonb)
             ))
    )
    AND (
          citing.decision_date IS NULL
       OR ${decisionDate}::date IS NULL
       OR citing.decision_date >= ${decisionDate}::date
        )
  `;

  // Two data-modifying CTEs over one table are only safe while no row can
  // match both, and none can: `revived` reads the two negative outcomes and
  // `contested` reads `resolved` ones. Postgres does not define which write
  // wins when a statement updates a row twice, so the disjointness is load
  // bearing, not incidental.
  // audit: skip — derived citation graph, not a user action
  const result: unknown = await tx.execute(sql`
    WITH revived AS (
      UPDATE ${caseLawCitations} c
         SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING},
             resolution_rule_id = NULL
        FROM ${caseLawDecisions} citing
       WHERE citing.id = c.citing_decision_id
         AND ${caseNumberKeyAmongSql(sql.raw("c.citation_key"), [citationKey])}
         AND ${citationReopenableByKeySql(sql.raw("c.resolution_status"))}
         AND ${affects}
      RETURNING c.id
    ),
    contested AS (
      UPDATE ${caseLawCitations} c
         SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING},
             cited_decision_id = NULL,
             resolution_rule_id = NULL
        FROM ${caseLawDecisions} citing, ${caseLawDecisions} cited
       WHERE citing.id = c.citing_decision_id
         AND cited.id = c.cited_decision_id
         AND cited.id <> ${decisionId}::uuid
         AND ${caseNumberKeyAmongSql(sql.raw("cited.citation_key"), [citationKey])}
         AND c.resolution_status = ${CITATION_RESOLUTION_STATUS.RESOLVED}
         AND ${affects}
      RETURNING c.id
    )
    SELECT (SELECT count(*)::int FROM revived)
         + (SELECT count(*)::int FROM contested) AS reopened
  `);

  const row = executedRows(result).at(0);
  return isRecord(row) ? toCount(row["reopened"]) : 0;
};

/**
 * The statement a drain of arriving identifiers runs
 * (`citation-arrivals.ts`): it reopens every citation the arrivals can answer
 * differently, through indexes only.
 *
 * `revivable` holds the negative outcomes an arriving key can now answer:
 * `unmatched` rows finding their first holder and `ambiguous` rows whose
 * candidate set changed, by the stored match key. `contestable` holds the
 * `resolved` rows drawn to another holder of an arriving key, which the
 * arrival may make ambiguous. The two read disjoint statuses and each update
 * re-checks its own, so no row is written twice by one statement.
 */
/**
 * A citation the arrival can answer: reached through its jurisdiction's
 * declared reach when unmarked, through its court-country marker when marked,
 * and not older than the arrival unless the citation names the arriving
 * number itself as a document number of a source that numbers across kinds,
 * which it names whatever the dates say
 * (`order-exempt-document-number`), whichever type of a retype pair the
 * arriving row still stores the number under. A citation linked by another
 * number keeps the date rule: the arrival cannot answer it differently.
 */
const citingReachedSql = ({
  joinedByOwnNumber,
}: {
  joinedByOwnNumber: boolean;
}): SQL => {
  // Only a source whose numbers name one document across kinds may be named
  // past the time rule; the arrival's own row says which source it is.
  const documentNumber = sql`(
            citation.identifier_type = ANY (${DOCUMENT_NUMBER_TYPES_SQL})
        AND EXISTS (
              SELECT 1
                FROM ${caseLawDecisions} arriving_decision
               WHERE arriving_decision.id = arriving.decision_id
                 AND ${holderNumbersAcrossKindsSql(sql.raw("arriving_decision"))}
            )
      )`;
  // The arms joined by the citation's own number already hold it to the
  // arrival's key and linked type; the contest arm joins by the holder.
  const namesArrival = joinedByOwnNumber
    ? documentNumber
    : sql`(
            ${documentNumber}
        AND ${effectiveCitationIdentifierTypeSql(sql.raw("citation.identifier_type"))}
              = ANY (${retypeLinkedTypesSql(sql.raw("arriving.type"))})
        AND ${citationIdentifierMatchKeySql({
          normalizedIdentifierValue: sql.raw(
            "citation.normalized_identifier_value",
          ),
          citationKey: sql.raw("citation.citation_key"),
        })} = arriving.match_key
      )`;
  return sql`
  (
       (
             citation.cited_court_country IS NULL
         AND citing.country = ANY (arriving.citing_countries)
       )
    OR ${courtCountryCueSql({ citingCountry: sql.raw("citing.country"), courtCountry: sql.raw("citation.cited_court_country") })}
         = ANY (arriving.court_country_cues)
  )
  AND (
        citing.decision_date IS NULL
     OR arriving.decision_date IS NULL
     OR citing.decision_date >= arriving.decision_date
     OR ${namesArrival}
      )`;
};

/** One arrival as the reopen statement reads it. */
export type ArrivingRow = {
  /** NULL for an identifier a removed decision held. */
  decision_id: string | null;
  type: DecisionIdentifierType;
  /**
   * `type`, or a type a retype of a source holding decisions in the
   * arrival's jurisdiction links to it (`retypeLinkedTypesHeldIn`): an
   * arrival is one row per linked type, so each probe is one equality on an
   * index.
   */
  linked_type: DecisionIdentifierType;
  match_key: string;
  decision_date: string | null;
  /** The citing countries the arrival's jurisdiction can answer. */
  citing_countries: readonly string[];
  /** The `citing:state` markers that reach the arrival. */
  court_country_cues: readonly string[];
};

/** Rows stored before the key existed, matched by their folded columns. */
const UNKEYED_REVIVABLE_SQL = sql`
      UNION ALL
      SELECT citation.id
        FROM arriving
        JOIN ${caseLawCitations} citation
          ON ${effectiveCitationIdentifierTypeSql(
            sql.raw("citation.identifier_type"),
          )} = arriving.linked_type
         AND ${citationIdentifierMatchKeySql({
           normalizedIdentifierValue: sql.raw(
             "citation.normalized_identifier_value",
           ),
           citationKey: sql.raw("citation.citation_key"),
         })} = arriving.match_key
        JOIN ${caseLawDecisions} citing
          ON citing.id = citation.citing_decision_id
       WHERE citation.identifier_match_key IS NULL
         AND ${citationReopenableByKeySql(sql.raw("citation.resolution_status"))}
         AND ${citingReachedSql({ joinedByOwnNumber: true })}`;

type ReopenStatementOptions = {
  arriving: readonly ArrivingRow[];
  /** Whether rows without a stored key remain to be matched by their columns. */
  matchUnkeyed: boolean;
  cap: number;
};

/** The one statement that reopens what the arrivals answer differently. */
export const reopenForArrivalsSql = ({
  arriving,
  matchUnkeyed,
  cap,
}: ReopenStatementOptions): SQL => {
  const unkeyed = matchUnkeyed ? UNKEYED_REVIVABLE_SQL : sql``;
  return sql`
    WITH arriving AS MATERIALIZED (
      SELECT a.decision_id, a.type, a.linked_type, a.match_key,
             a.decision_date, a.citing_countries, a.court_country_cues
        FROM jsonb_to_recordset(${JSON.stringify(arriving)}::text::jsonb) AS a(
          decision_id uuid,
          type varchar,
          linked_type varchar,
          match_key varchar,
          decision_date date,
          citing_countries varchar[],
          court_country_cues varchar[]
        )
    ),
    revivable AS MATERIALIZED (
      SELECT citation.id
        FROM arriving
        JOIN ${caseLawCitations} citation
          ON ${effectiveCitationIdentifierTypeSql(
            sql.raw("citation.identifier_type"),
          )} = arriving.linked_type
         AND citation.identifier_match_key = arriving.match_key
        JOIN ${caseLawDecisions} citing
          ON citing.id = citation.citing_decision_id
       WHERE ${citationReopenableByKeySql(sql.raw("citation.resolution_status"))}
         AND ${citingReachedSql({ joinedByOwnNumber: true })}
      ${unkeyed}
    ),
    contestable AS MATERIALIZED (
      SELECT citation.id
        FROM arriving
        JOIN ${caseLawDecisionIdentifiers} holder
          ON holder.type = arriving.linked_type
         AND ${caseNumberMatchKeySql(sql.raw("holder.normalized_value"))} = arriving.match_key
         AND holder.decision_id IS DISTINCT FROM arriving.decision_id
        JOIN ${caseLawCitations} citation
          ON citation.cited_decision_id = holder.decision_id
        JOIN ${caseLawDecisions} citing
          ON citing.id = citation.citing_decision_id
       WHERE citation.resolution_status = ${CITATION_RESOLUTION_STATUS.RESOLVED}
         AND ${citingReachedSql({ joinedByOwnNumber: false })}
    ),
    revived AS (
      UPDATE ${caseLawCitations} citation
         SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING},
             resolution_rule_id = NULL
       WHERE citation.id IN (SELECT id FROM revivable)
         AND ${citationReopenableByKeySql(sql.raw("citation.resolution_status"))}
      RETURNING citation.id
    ),
    contested AS (
      UPDATE ${caseLawCitations} citation
         SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING},
             cited_decision_id = NULL,
             resolution_rule_id = NULL
       WHERE citation.id IN (SELECT id FROM contestable)
         AND citation.resolution_status = ${CITATION_RESOLUTION_STATUS.RESOLVED}
      RETURNING citation.id
    )
    ${reopenedSelectSql(
      sql`SELECT id FROM revived UNION ALL SELECT id FROM contested`,
      cap,
    )}
  `;
};

/** One identifier a stored decision holds, as the citation graph reads it. */
export type CitationArrival = {
  /** The holder now; null for an identifier a removed decision held. */
  decisionId: SafeId<"caseLawDecision"> | null;
  type: DecisionIdentifierType;
  /** The identifier's normalized value under `caseNumberMatchKey`. */
  matchKey: string;
  /** The decision's country, which decides whose citations it can answer. */
  jurisdiction: CaseLawJurisdiction;
  /** The decision's date; a citation older than it was never about it. */
  decisionDate: string | null;
};

/**
 * Arrivals reopening as one statement, with the settle bound that keeps a
 * drain's cost independent of how often its decisions are cited: the bound
 * one decision write had, per decision, up to a ceiling for the drain.
 */
const CITATION_ARRIVAL_DRAIN_SETTLE_CEILING = 5000;

const settleCapFor = (
  arrivals: readonly CitationArrival[],
  ceiling: number = CITATION_ARRIVAL_DRAIN_SETTLE_CEILING,
): number =>
  Math.min(
    CITATION_ARRIVAL_SETTLE_CAP *
      new Set(arrivals.map(({ decisionId }) => decisionId)).size,
    ceiling,
  );

/** The citing countries whose citations a decision of `jurisdiction` can answer. */
const citingCountriesReaching = (jurisdiction: CaseLawJurisdiction): string[] =>
  citationResolutionPolicyRows().flatMap(
    ({ jurisdiction: citing, resolvesTo }) =>
      resolvesTo.includes(jurisdiction) ? [citing] : [],
  );

/**
 * Whether any citation still waits for its stored key. One probe of the
 * repair's partial index, which is empty once the repair has run.
 */
export const UNKEYED_CITATIONS_REMAIN_SQL = sql`
  SELECT EXISTS (
    SELECT 1
      FROM ${caseLawCitations}
     WHERE ${citationIdentifierMatchKeyPendingSql({
       identifierMatchKey: caseLawCitations.identifierMatchKey,
       normalizedIdentifierValue: caseLawCitations.normalizedIdentifierValue,
       citationKey: caseLawCitations.citationKey,
     })}
  ) AS remain`;

const unkeyedCitationsRemain = async (
  tx: CitationGraphTransaction,
): Promise<boolean> => {
  const row = executedRows(await tx.execute(UNKEYED_CITATIONS_REMAIN_SQL)).at(
    0,
  );
  return isRecord(row) && row["remain"] === true;
};

/** The arrivals as the statement reads them; an arrival nobody can cite is dropped. */
export const arrivingRowsOf = (
  arrivals: readonly CitationArrival[],
): ArrivingRow[] =>
  arrivals.flatMap((arrival) => {
    const citingCountries = citingCountriesReaching(arrival.jurisdiction);
    const courtCountryCues = courtCountryCuesAdmitting({
      jurisdiction: arrival.jurisdiction,
      decisionDate: arrival.decisionDate,
    });
    return citingCountries.length === 0 && courtCountryCues.length === 0
      ? []
      : retypeLinkedTypesHeldIn(arrival.type, arrival.jurisdiction).map(
          (linkedType) => ({
            decision_id: arrival.decisionId,
            type: arrival.type,
            linked_type: linkedType,
            match_key: arrival.matchKey,
            decision_date: arrival.decisionDate,
            citing_countries: citingCountries,
            court_country_cues: courtCountryCues,
          }),
        );
  });

/**
 * Reopen every citation the arrivals can answer differently, in one
 * statement (`reopenForArrivalsSql`).
 *
 * Exactly the rows the per-decision reopen selected for each arrival, which
 * `citation-arrivals.db.test.ts` holds it to, read through indexes: the
 * stored key on the citation side, the identifiers' match-key index on the
 * holder side, and the cited-decision index from a holder to its citations.
 */
export const reopenCitationsForArrivals = async (
  tx: CitationGraphTransaction,
  arrivals: readonly CitationArrival[],
  cap: number = settleCapFor(arrivals),
): Promise<ReopenedCitations> => {
  const arriving = arrivingRowsOf(arrivals);
  if (arriving.length === 0) {
    return NOTHING_REOPENED;
  }
  // Rows stored before the key existed are matched by their folded columns
  // until the repair has keyed them; the arm is left out once none remain.
  const matchUnkeyed = await unkeyedCitationsRemain(tx);
  // audit: skip — reopens derived public case-law citation resolutions
  const result: unknown = await tx.execute(
    reopenForArrivalsSql({ arriving, matchUnkeyed, cap }),
  );
  return reopenedOf(result);
};

const IDENTIFIER_TYPES: ReadonlySet<string> = new Set(
  Object.values(DECISION_IDENTIFIER_TYPES),
);

export const isDecisionIdentifierType = (
  value: unknown,
): value is DecisionIdentifierType =>
  typeof value === "string" && IDENTIFIER_TYPES.has(value);

const decodeArrival = (row: unknown): CitationArrival => {
  if (!isRecord(row)) {
    return panic("Invalid citation arrival row");
  }
  const decisionId = row["decision_id"];
  const type = row["identifier_type"];
  const matchKey = row["match_key"];
  const jurisdiction = row["jurisdiction"];
  const decisionDate = row["decision_date"];
  return (typeof decisionId === "string" || decisionId === null) &&
    isDecisionIdentifierType(type) &&
    typeof matchKey === "string" &&
    typeof jurisdiction === "string" &&
    isCaseLawJurisdiction(jurisdiction) &&
    (typeof decisionDate === "string" || decisionDate === null)
    ? {
        decisionId:
          decisionId === null
            ? null
            : brandPersistedCaseLawDecisionId(decisionId),
        type,
        matchKey,
        jurisdiction,
        decisionDate,
      }
    : panic("Invalid citation arrival row");
};

/** Arrivals one drain takes by default; the next drain continues where it stopped. */
const CITATION_ARRIVAL_DRAIN_LIMIT = 2000;

export type CitationArrivalDrain = {
  /** Arrivals taken from the queue. */
  drained: number;
  reopened: number;
  settled: CitationResolutionCounts | null;
};

export const NOTHING_DRAINED: CitationArrivalDrain = {
  drained: 0,
  reopened: 0,
  settled: null,
};

/**
 * Take up to `limit` queued arrivals, oldest first, reopen what they answer
 * and settle at most `settleCeiling` of it, in the caller's graph
 * transaction, which also deletes them. Drains are serialized by the graph
 * lock, so no two take the same rows, and one that does not commit leaves
 * its arrivals for the next. Reopened rows past the settle bound stay
 * pending for the walk.
 *
 * Two callers: a decision write's drain after it commits, and the standing
 * walk, which takes whatever those left behind before each batch.
 */
export const drainCitationArrivalsIn = async (
  tx: CitationGraphTransaction,
  {
    limit = CITATION_ARRIVAL_DRAIN_LIMIT,
    settleCeiling = CITATION_ARRIVAL_DRAIN_SETTLE_CEILING,
  }: { limit?: number; settleCeiling?: number } = {},
): Promise<CitationArrivalDrain> => {
  // audit: skip — derived public case-law citation queue, not a user action
  const taken: unknown = await tx.execute(sql`
    WITH picked AS (
      SELECT id
        FROM ${caseLawCitationArrivals}
       ORDER BY id
       LIMIT ${limit}
    )
    DELETE FROM ${caseLawCitationArrivals} arrival
     USING picked
     WHERE arrival.id = picked.id
    RETURNING arrival.decision_id::text AS decision_id,
              arrival.identifier_type,
              arrival.match_key,
              arrival.jurisdiction,
              arrival.decision_date::text AS decision_date
  `);
  const arrivals = executedRows(taken).map(decodeArrival);
  if (arrivals.length === 0) {
    return NOTHING_DRAINED;
  }
  const cap = settleCapFor(arrivals, settleCeiling);
  const reopened = await reopenCitationsForArrivals(tx, arrivals, cap);
  return {
    drained: arrivals.length,
    reopened: reopened.reopened,
    settled: await settleReopenedCitations(tx, [reopened], cap),
  };
};

/**
 * Reopen every citation a set of keys can now answer differently.
 *
 * The bulk shape of `reopenCitationsForDecisionKey`, for callers that change
 * many decisions' keys at once — the key backfill writes five thousand per
 * statement, and calling the single-decision path per key would take the graph
 * lock five thousand times.
 *
 * Deliberately more conservative than the single-decision path: it does not
 * know which jurisdiction or date each key arrived under, so it reopens every
 * citation those keys touch and lets the resolver re-decide. Reopening a row
 * that turns out to resolve the same way costs one indexed lookup; failing to
 * reopen one leaves a wrong edge nothing revisits, and the two are not
 * comparable.
 *
 * Both arms matter. A key finding its first holder revives the citations that
 * gave up on it; a key finding a *second* holder retracts the edges drawn to
 * the first, which is the transition a backfill assigning an already-held key
 * creates and the one that leaves an arbitrary authority edge behind.
 */
export const reopenCitationsForKeys = async (
  tx: CitationGraphTransaction,
  citationKeys: readonly string[],
): Promise<ReopenedCitations> => {
  const [firstKey, ...otherKeys] = citationKeys;
  if (firstKey === undefined) {
    return NOTHING_REOPENED;
  }
  const keys = [firstKey, ...otherKeys] as const;
  // Disjoint arms again: `revived` reads the negative outcomes, `contested`
  // reads `resolved`, and no row can match both.
  // audit: skip — derived citation graph, not a user action
  const result: unknown = await tx.execute(sql`
    WITH revived AS (
      UPDATE ${caseLawCitations} c
         SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING},
             resolution_rule_id = NULL
       WHERE ${caseNumberKeyAmongSql(sql.raw("c.citation_key"), keys)}
         AND ${citationReopenableByKeySql(sql.raw("c.resolution_status"))}
      RETURNING c.id
    ),
    contested AS (
      UPDATE ${caseLawCitations} c
         SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING},
             cited_decision_id = NULL,
             resolution_rule_id = NULL
        FROM ${caseLawDecisions} cited
       WHERE cited.id = c.cited_decision_id
         AND ${caseNumberKeyAmongSql(sql.raw("cited.citation_key"), keys)}
         AND c.resolution_status = ${CITATION_RESOLUTION_STATUS.RESOLVED}
      RETURNING c.id
    )
    ${reopenedSelectSql(
      sql`SELECT id FROM revived UNION ALL SELECT id FROM contested`,
    )}
  `);
  return reopenedOf(result);
};

/**
 * Re-adjudicate every citation a decision *makes*, after its own identity
 * changed.
 *
 * The outgoing direction, and the one that is easiest to forget because the
 * decision is the subject rather than the object. A citing decision's
 * jurisdiction and date are not description: they are the resolver's policy
 * filter and its time filter. Moving the date past a candidate's turns an
 * `unmatched` citation into a resolvable one; moving it back invalidates a
 * `resolved` edge that was honest under the old date. Neither is discoverable
 * from the cited side, and the walk excludes terminal rows, so nothing else
 * would ever ask again.
 *
 * Every non-pending row, not just the negatives: a date moving backwards
 * retracts, a date moving forwards revives, and this cannot tell which without
 * redoing the adjudication that the resolver owns. A `resolved` row keeps its
 * link until that answer, as in `reopenCitationsResolvedTo`.
 *
 * Bounded by the citing index, so the cost is this decision's own citations.
 */
export const reopenCitationsFrom = async (
  tx: CitationGraphTransaction,
  decisionId: SafeId<"caseLawDecision">,
): Promise<number> => {
  // audit: skip — derived citation graph, not a user action
  const result: unknown = await tx.execute(sql`
    WITH requeued AS (
      UPDATE ${caseLawCitations}
         SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING}::text,
             resolution_rule_id = NULL
       WHERE citing_decision_id = ${decisionId}::uuid
         AND resolution_status <> ${CITATION_RESOLUTION_STATUS.PENDING}
      RETURNING id
    )
    SELECT count(*)::int AS reopened FROM requeued
  `);
  const row = executedRows(result).at(0);
  return isRecord(row) ? toCount(row["reopened"]) : 0;
};

/**
 * Put a named, bounded set of citations back into the pending queue.
 *
 * The generic re-entry path: `reopenCitationsForDecisionKey` is what the
 * ingestion pipeline uses because it knows a key rather than a set of rows,
 * and an adjudication pass over `ambiguous` rows knows the opposite. Both end
 * in the same place, so the queue has one door.
 *
 * Bounded by the caller's list, and the list is the caller's bound to keep;
 * this refuses an unbounded one by construction because it takes ids.
 * Unlike the identity paths it clears the link: its callers want a new answer.
 */
export const reopenCitations = async (
  tx: CitationGraphTransaction,
  citationIds: readonly SafeId<"caseLawCitation">[],
): Promise<number> => {
  if (citationIds.length === 0) {
    return 0;
  }
  // audit: skip — derived citation graph, not a user action
  const result: unknown = await tx.execute(sql`
    WITH reopened AS (
      UPDATE ${caseLawCitations}
         SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING}::text,
             cited_decision_id = NULL,
             resolution_rule_id = NULL
       WHERE id = ANY (ARRAY[${sql.join(
         citationIds.map((id) => sql`${id}`),
         sql`, `,
       )}]::uuid[])
         AND resolution_status <> ${CITATION_RESOLUTION_STATUS.PENDING}
      RETURNING id
    )
    SELECT count(*)::int AS reopened FROM reopened
  `);
  const row = executedRows(result).at(0);
  return isRecord(row) ? toCount(row["reopened"]) : 0;
};

/**
 * Put every resolved citation of the holders back into the pending queue,
 * each keeping its link until the walk answers again. For a write that
 * changes a page of holders at once: most of those links still hold, and
 * hiding or clearing them would empty the decisions they point at until the
 * walk returns.
 */
export const requeueCitationsResolvedTo = async (
  tx: CitationGraphTransaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<number> => {
  if (decisionIds.length === 0) {
    return 0;
  }
  // audit: skip — derived citation graph, not a user action
  const result: unknown = await tx.execute(sql`
    WITH requeued AS (
      UPDATE ${caseLawCitations}
         SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING}::text,
             resolution_rule_id = NULL,
             resolution_attempted_at = NULL
       WHERE cited_decision_id = ANY (ARRAY[${sql.join(
         decisionIds.map((id) => sql`${id}`),
         sql`, `,
       )}]::uuid[])
         AND resolution_status = ${CITATION_RESOLUTION_STATUS.RESOLVED}
      RETURNING id
    )
    SELECT count(*)::int AS requeued FROM requeued
  `);
  const row = executedRows(result).at(0);
  return isRecord(row) ? toCount(row["requeued"]) : 0;
};

export type ReadjudicateAmbiguousCitationsOptions = {
  limit: number;
  /** Cursor from the previous batch; null starts at the beginning. */
  after: CitationResolutionCursor | null;
};

export type ReadjudicateAmbiguousCitationsBatch = CitationResolutionCounts & {
  /** Where to continue; null when the batch reached the end of the walk. */
  cursor: CitationResolutionCursor | null;
};

/**
 * Ask the resolver again about one bounded slice of the `ambiguous` rows.
 *
 * The adjudication tier's door into the queue. A new rule changes the answer
 * for rows the walk has already settled, and settled rows leave the walk's
 * predicate, so nothing revisits them unless something puts them back. This
 * reopens a keyset batch of ambiguous rows and resolves them in the same
 * transaction, under the same lock, so the rows never sit pending where the
 * standing walk could race for them.
 *
 * Idempotent: a row the rule cannot decide comes back `ambiguous` with a new
 * attempt time and nothing else changed, so a second pass over the same range
 * finds the same rows and rewrites the same answers.
 */
export const readjudicateAmbiguousCitations = async (
  scopedDb: ScopedDb,
  { limit, after }: ReadjudicateAmbiguousCitationsOptions,
): Promise<ReadjudicateAmbiguousCitationsBatch> =>
  await runExclusiveCitationGraphTransaction(scopedDb, async (tx) => {
    // audit: skip — derived citation graph, not a user action
    const picked: unknown = await tx.execute(sql`
      WITH slice AS (
        SELECT c.id, c.citing_decision_id
          FROM ${caseLawCitations} c
         WHERE c.resolution_status = ${CITATION_RESOLUTION_STATUS.AMBIGUOUS}
           AND c.citation_key IS NOT NULL
           ${
             after === null
               ? sql``
               : sql`AND (c.citing_decision_id, c.id) > (${after.citingDecisionId}::uuid, ${after.citationId}::uuid)`
           }
         ORDER BY c.citing_decision_id, c.id
         LIMIT ${limit}
      ),
      reopened AS (
        UPDATE ${caseLawCitations} target
           SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING}::text,
               resolution_rule_id = NULL
          FROM slice
         WHERE target.id = slice.id
        RETURNING target.id
      )
      SELECT (SELECT count(*)::int FROM reopened) AS reopened,
             (SELECT citing_decision_id::text
                FROM slice ORDER BY citing_decision_id DESC, id DESC LIMIT 1)
               AS last_citing_decision_id,
             (SELECT id::text
                FROM slice ORDER BY citing_decision_id DESC, id DESC LIMIT 1)
               AS last_citation_id,
             (SELECT array_agg(id::text) FROM slice) AS ids
    `);
    const pickedRow = executedRows(picked).at(0);
    if (!isRecord(pickedRow) || !Array.isArray(pickedRow["ids"])) {
      return { ...EMPTY_COUNTS, cursor: null };
    }
    const ids = pickedRow["ids"].filter(
      (id): id is string => typeof id === "string",
    );
    if (ids.length === 0) {
      return { ...EMPTY_COUNTS, cursor: null };
    }
    const citingDecisionId = pickedRow["last_citing_decision_id"];
    const citationId = pickedRow["last_citation_id"];
    const cursor =
      typeof citingDecisionId === "string" && typeof citationId === "string"
        ? { citingDecisionId, citationId }
        : null;

    // audit: skip — derived citation graph, not a user action
    const result: unknown = await tx.execute(
      resolutionStatement(sql`
        AND c.id = ANY (ARRAY[${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )}]::uuid[])
      `),
    );
    const row = executedRows(result).at(0);
    return { ...(isRecord(row) ? countsOf(row) : EMPTY_COUNTS), cursor };
  });

/**
 * How much work the walk has left. Read on the summary interval rather than
 * per batch: it is an index-only count over the burn-down index, which shrinks
 * as the walk proceeds but is a full traversal of what remains.
 *
 * Counted over the same predicate the walk selects on, not a narrower one. The
 * idle-contradiction warning compares this number against what a window
 * examined, so a gauge that read zero while the walk still had rows to settle
 * would turn the one signal that catches a wedged walk into noise — and it
 * would do so exactly in the case the second arm of the predicate exists for.
 */
export const countPendingCitations = async (
  scopedDb: ScopedDb,
): Promise<number> =>
  await scopedDb(async (tx) => {
    const result: unknown = await tx.execute(sql`
      SELECT count(*)::int AS pending
        FROM ${caseLawCitations} c
       WHERE ${unsettledCitationSql({
         resolutionStatus: sql.raw("c.resolution_status"),
         citedDecisionId: sql.raw("c.cited_decision_id"),
         citationKey: sql.raw("c.citation_key"),
       })}
    `);
    const row = executedRows(result).at(0);
    return isRecord(row) ? toCount(row["pending"]) : 0;
  });
