import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import {
  isEligibleLegislationExpression,
  LEGISLATION_APPLICABLE_EXPRESSION_KINDS,
  LEGISLATION_APPLICABLE_WINDOW_DISPOSITION,
  type LegislationExpressionEligibility,
  type LegislationExpressionKind,
  openClaimCutoff,
} from "@stll/api-contract/legislation-expression";
import {
  isLegislationWindowStatus,
  LEGISLATION_WINDOW_STATUSES,
  type LegislationDocumentStatus,
} from "@stll/api-contract/legislation-status";
import { PUBLIC_COUNTRY_LEGAL_DAY_TIME_ZONE } from "@stll/api-contract/public-country-legal-day";

import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

/** Works with no version window sort below every dated consolidation. */
export const UNVERSIONED_SORT_DATE = "0001-01-01";

/**
 * The sort key versions are ordered and keyset-paged by: the window opening,
 * with unversioned works below every dated consolidation.
 */
export const versionSortKey = (validFrom: SQLWrapper): SQL =>
  sql`coalesce(${validFrom}, DATE '${sql.raw(UNVERSIONED_SORT_DATE)}')`;

/**
 * A stored version as an applicability read sees it: its window, the two
 * fields that decide whether that window may answer at all, and the stored
 * status that decides whether it may be called in force. Every read that asks
 * "which text applied then" takes the whole reference, so a window can never
 * be matched against a date without its disposition and kind, nor claimed in
 * force without its status and claim cutoff.
 */
export type LegislationVersionRef = {
  country: SQLWrapper;
  validFrom: SQLWrapper;
  validTo: SQLWrapper;
  disposition: SQLWrapper;
  kind: SQLWrapper;
  claimCutoff: SQLWrapper;
  status: SQLWrapper;
};

type LegislationVersionColumns = {
  country: SQLWrapper;
  versionValidFrom: SQLWrapper;
  versionValidTo: SQLWrapper;
  windowDisposition: SQLWrapper;
  expressionKind: SQLWrapper;
  claimCutoff: SQLWrapper;
  status: SQLWrapper;
};

/** The reference for `legislation_documents` or a Drizzle alias of it. */
export const legislationVersionRef = (
  table: LegislationVersionColumns,
): LegislationVersionRef => ({
  country: table.country,
  validFrom: table.versionValidFrom,
  validTo: table.versionValidTo,
  disposition: table.windowDisposition,
  kind: table.expressionKind,
  claimCutoff: table.claimCutoff,
  status: table.status,
});

const SQL_ALIAS = /^[a-z_][a-z0-9_]*$/u;

/**
 * The reference for a `legislation_documents` row bound to a table alias in
 * hand-written SQL (`FROM legislation_documents AS newer`).
 */
export const legislationVersionRefAt = (
  tableAlias: string,
): LegislationVersionRef => {
  if (!SQL_ALIAS.test(tableAlias)) {
    return panic(`Not a SQL table alias: ${tableAlias}`);
  }
  return {
    country: sql.raw(`${tableAlias}.country`),
    validFrom: sql.raw(`${tableAlias}.version_valid_from`),
    validTo: sql.raw(`${tableAlias}.version_valid_to`),
    disposition: sql.raw(`${tableAlias}.window_disposition`),
    kind: sql.raw(`${tableAlias}.expression_kind`),
    claimCutoff: sql.raw(`${tableAlias}.claim_cutoff`),
    status: sql.raw(`${tableAlias}.status`),
  };
};

const APPLICABLE_KINDS_SQL = sql.raw(
  LEGISLATION_APPLICABLE_EXPRESSION_KINDS.map((kind) => `'${kind}'`).join(", "),
);
const APPLICABLE_DISPOSITION_SQL = sql.raw(
  `'${LEGISLATION_APPLICABLE_WINDOW_DISPOSITION}'`,
);

/**
 * Whether a version can answer a point-in-time read at all: an effective
 * window of an applicable kind. The SQL twin of
 * `isEligibleLegislationExpression`, built from the same constants.
 *
 * A version that fails it (never in force, an inconsistent publisher window,
 * a withdrawn tombstone, a promulgated text) stays readable as history, but
 * no applicability read may return it, count it or let it hide another.
 */
export const eligibleExpression = (ref: LegislationVersionRef): SQL => sql`(
  ${ref.disposition} = ${APPLICABLE_DISPOSITION_SQL}
  AND ${ref.kind} IN (${APPLICABLE_KINDS_SQL})
)`;

/**
 * Whether a version is still listed by its publisher. A withdrawn version is a
 * tombstone: openable by its id, labelled, and absent from every listing and
 * default.
 */
export const notWithdrawn = (ref: LegislationVersionRef): SQL =>
  sql`(${ref.disposition} <> ${sql.raw(`'withdrawn'`)})`;

/**
 * Whether a version's kind can answer for its Work at all, whatever its
 * window: a promulgated text never does.
 */
export const applicableKind = (ref: LegislationVersionRef): SQL =>
  sql`(${ref.kind} IN (${APPLICABLE_KINDS_SQL}))`;

/**
 * Whether the version's window has opened by `asOf`. A null opening marks a
 * work kept as one unversioned text, or a version whose publisher gave no
 * start: either sorts below every dated version (`versionSortKey`).
 */
export const openedBy = (ref: LegislationVersionRef, asOf: SQLWrapper): SQL =>
  sql`(${ref.validFrom} IS NULL OR ${ref.validFrom} <= ${asOf})`;

/** Whether a version has exactly the applied date supplied by a prior read. */
export const opensOn = (ref: LegislationVersionRef, date: SQLWrapper): SQL =>
  sql`(${eligibleExpression(ref)} AND ${ref.validFrom} = ${date})`;

/**
 * Whether the version has a stated opening on or before `date`. Unlike
 * `openedBy`, a version with no opening never qualifies: counts of dated
 * wordings are built on it.
 */
export const opensOnOrBefore = (
  ref: LegislationVersionRef,
  date: SQLWrapper,
): SQL => sql`(${ref.validFrom} <= ${date})`;

/** Whether the version has a stated opening strictly before `date`. */
export const opensBefore = (
  ref: LegislationVersionRef,
  date: SQLWrapper,
): SQL => sql`(${ref.validFrom} < ${date})`;

/**
 * Whether the version states an opening at all: the versions a Work's history
 * steps through. A work kept as one unversioned text has none.
 */
export const isDated = (ref: LegislationVersionRef): SQL =>
  sql`(${ref.validFrom} IS NOT NULL)`;

/**
 * Whether one version comes before another in its Work's history: an earlier
 * opening, or the same opening and a lower id. The order the version list
 * pages by, so a step from one version to the next is the same everywhere.
 */
export const precedesInHistory = (
  earlier: { ref: LegislationVersionRef; id: SQLWrapper },
  later: { ref: LegislationVersionRef; id: SQLWrapper },
): SQL =>
  sql`((${earlier.ref.validFrom}, ${earlier.id}) < (${later.ref.validFrom}, ${later.id}))`;

/** The stored window of one read row, as ISO days. */
export type StoredWindow = {
  versionValidFrom: string | null;
  versionValidTo: string | null;
};

/**
 * Whether a row's stated window covers `day`, over values already read.
 * Unlike `windowAppliesOn`, a window with no stated opening covers no day: such a
 * version can be served, but its date was never tested.
 */
export const statedWindowCovers = (
  { versionValidFrom, versionValidTo }: StoredWindow,
  day: string,
): boolean =>
  versionValidFrom !== null &&
  versionValidFrom <= day &&
  (versionValidTo === null || versionValidTo > day);

/** `openedBy` over values already read: an unstated opening counts as open. */
export const storedWindowOpenedBy = (
  { versionValidFrom }: Pick<StoredWindow, "versionValidFrom">,
  day: string,
): boolean => versionValidFrom === null || versionValidFrom <= day;

/** Whether the version's window opens after `asOf`. */
export const opensAfter = (ref: LegislationVersionRef, asOf: SQLWrapper): SQL =>
  sql`(${ref.validFrom} > ${asOf})`;

/** Whether the version's window is still open on `asOf`. */
export const stillOpenOn = (
  ref: LegislationVersionRef,
  asOf: SQLWrapper,
): SQL => sql`(${ref.validTo} IS NULL OR ${ref.validTo} > ${asOf})`;

/**
 * An eligible version whose window covers the given date. The window is the
 * corpus half-open interval `[version_valid_from, version_valid_to)`, so a
 * version whose successor opens on that date has already ended on it. A null
 * `version_valid_from` on an eligible version marks a work kept as a single
 * unversioned text. It can be served, but wordingCheck marks its date unchecked.
 *
 * Every read that answers "which text applied then" builds on this one
 * predicate: the listing (on the jurisdiction’s legal day) and the point-in-time read (at a
 * caller-supplied date) must not be able to disagree about a boundary, nor
 * about which versions may answer.
 *
 * A null date (a country without a legal day) is a date no window covers, an
 * unstated one included: the answer is false, never true and never null.
 *
 * It selects a wording; it never says the wording is in force. A version whose
 * publisher states no window status still answers its dates, served with that
 * statement. A read that claims "in force" uses `inForceOn`.
 */
export const windowAppliesOn = (
  ref: LegislationVersionRef,
  asOf: SQLWrapper,
): SQL =>
  sql`(${asOf} IS NOT NULL AND ${eligibleExpression(ref)} AND ${openedBy(ref, asOf)} AND ${stillOpenOn(ref, asOf)})`;

// The ELI need not encode a country. Use the selected row's jurisdiction,
// with one instant across all statements in the read transaction.
export const legalDayAt = (
  country: SQLWrapper,
  instant: SQLWrapper = sql`transaction_timestamp()`,
) =>
  sql`(${instant} AT TIME ZONE (${sqlCaseFragment({
    operand: sql`${country}`,
    branches: Object.entries(PUBLIC_COUNTRY_LEGAL_DAY_TIME_ZONE).map(
      ([code, zone]) => sql`WHEN ${code} THEN ${zone}`,
    ),
    // The map is total over the countries a read serves. PostgreSQL may still
    // evaluate this for a stored row of another country before the country
    // filter drops it, so such a row has no legal day: no comparison with it
    // holds, and it never takes another place's day.
    fallback: sql`NULL::text`,
  })}))::date`;

/** `windowAppliesOn` at the version's own legal day. */
export const windowAppliesToday = (ref: LegislationVersionRef): SQL =>
  windowAppliesOn(ref, legalDayAt(ref.country));

const WINDOW_STATUSES_SQL = sql.raw(
  LEGISLATION_WINDOW_STATUSES.map((status) => `'${status}'`).join(", "),
);

/**
 * Whether a version's stored status is one its window answers. `current` and
 * `historical` only say whether the dates cover a day; `unknown`, `repealed`
 * and `draft` are publisher statements, and a version holding one is never
 * claimed in force from its dates. It is still the wording on record for its
 * window, served with the statement (`legislationStatusToday`).
 */
const statusReadsFromWindow = (ref: LegislationVersionRef): SQL =>
  sql`(${ref.status} IN (${WINDOW_STATUSES_SQL}))`;

const hasOpenClaimCutoff = (ref: LegislationVersionRef) =>
  sql`(${ref.validTo} IS NULL AND ${ref.claimCutoff} IS NOT NULL)`;

/** The cutoff bounds a claim only. It never closes or selects a wording. */
export const claimExpiredOn = (
  ref: LegislationVersionRef,
  day: SQLWrapper,
): SQL => sql`(${hasOpenClaimCutoff(ref)} AND ${ref.claimCutoff} <= ${day})`;

/** Ranking reads the publisher window before checking the selected claim. */
export const statedInForceOn = (
  ref: LegislationVersionRef,
  day: SQLWrapper,
): SQL => sql`(${windowAppliesOn(ref, day)} AND ${statusReadsFromWindow(ref)})`;

export const inForceOn = (ref: LegislationVersionRef, asOf: SQLWrapper): SQL =>
  sql`(${statedInForceOn(ref, asOf)} AND NOT ${claimExpiredOn(ref, asOf)})`;

/** `inForceOn` at the version's own legal day. */
export const inForceToday = (ref: LegislationVersionRef): SQL =>
  inForceOn(ref, legalDayAt(ref.country));

/**
 * Where a version read with its stored status stands on `day`, over values
 * already read: the `inForceOn` rule for one row. Its half-open window
 * `[from, to)` decides only when the stored status is one the window answers;
 * a publisher statement (`unknown`, `repealed`, `draft`) leaves its standing
 * `status_unknown`. A consolidation published ahead of its start date is not
 * yet in force, never outdated.
 */
export const versionStandingOn = (
  version: StoredWindow & { status: string; claimCutoff: string | null },
  day: string,
): "current" | "not_yet_in_force" | "outdated" | "status_unknown" => {
  const { status, versionValidFrom, versionValidTo } = version;
  const claimCutoff = openClaimCutoff(version);
  if (
    !isLegislationWindowStatus(status) ||
    (claimCutoff !== null && day >= claimCutoff)
  ) {
    return "status_unknown";
  }
  if (versionValidFrom !== null && versionValidFrom > day) {
    return "not_yet_in_force";
  }
  return versionValidTo === null || versionValidTo > day
    ? "current"
    : "outdated";
};

/**
 * A version's status as of today. `current` and `historical` only say whether
 * the version is in force, and a stored one dates from ingest, so a version
 * with a stated window is `current` exactly while `inForceToday` holds and
 * `historical` before it opens and after it closes. A version with no stated
 * opening has no window to read, and `repealed`, `draft` and `unknown` are
 * publisher statements; those are returned as stored. Where today is no legal
 * day, whether a version is in force is `unknown`, whatever window it states.
 *
 * Every read that shows or filters on a version's status goes through this,
 * so a consolidation published ahead of its start date turns `current` on
 * that date, and its predecessor `historical`, without a re-ingest.
 */
export const legislationStatusToday = (
  ref: LegislationVersionRef,
  claims: "stored" | "none" = "stored",
): SQL<LegislationDocumentStatus> => sql<LegislationDocumentStatus>`(CASE
  WHEN NOT ${statusReadsFromWindow(ref)} THEN ${ref.status}
  WHEN ${legalDayAt(ref.country)} IS NULL${claims === "none" ? sql`` : sql` OR ${claimExpiredOn(ref, legalDayAt(ref.country))}`} THEN 'unknown'
  WHEN ${ref.validFrom} IS NOT NULL
    THEN CASE
      WHEN ${statedInForceOn(ref, legalDayAt(ref.country))} THEN 'current'
      ELSE 'historical'
    END
  ELSE ${ref.status}
END)`;

/** An open wording with a cutoff never announces an opening. */
export const eligibleAtOpening = (ref: LegislationVersionRef) =>
  sql`(${isDated(ref)} AND ${eligibleExpression(ref)} AND NOT ${hasOpenClaimCutoff(ref)})`;

/** A version reference plus the Work key and id it is ordered by. */
export type LegislationVersionRow = LegislationVersionRef & {
  id: SQLWrapper;
  sourceId: SQLWrapper;
  eli: SQLWrapper;
  language: SQLWrapper;
};

/** The row for `legislation_documents` or a Drizzle alias of it. */
export const legislationVersionRow = (
  table: LegislationVersionColumns & {
    id: SQLWrapper;
    sourceId: SQLWrapper;
    eli: SQLWrapper;
    language: SQLWrapper;
  },
): LegislationVersionRow => ({
  ...legislationVersionRef(table),
  id: table.id,
  sourceId: table.sourceId,
  eli: table.eli,
  language: table.language,
});

/** `legislationVersionRow` for a row bound to an alias in hand-written SQL. */
export const legislationVersionRowAt = (
  tableAlias: string,
): LegislationVersionRow => ({
  ...legislationVersionRefAt(tableAlias),
  id: sql.raw(`${tableAlias}.id`),
  sourceId: sql.raw(`${tableAlias}.source_id`),
  eli: sql.raw(`${tableAlias}.eli`),
  language: sql.raw(`${tableAlias}.language`),
});

const newerRef = legislationVersionRefAt("newer");

/**
 * The one applicable consolidation of its Work on `asOf`: no later eligible
 * window covering the same date exists for the row's `(source, eli,
 * language)`. The anti-join keeps a listing flat, so Postgres can stop at the
 * page limit.
 */
export const isVersionOfWorkAt = (
  row: LegislationVersionRow,
  asOf: SQLWrapper,
): SQL => sql`NOT EXISTS (
    SELECT 1
    FROM legislation_documents AS newer
    WHERE newer.source_id = ${row.sourceId}
      AND newer.eli = ${row.eli}
      AND newer.language = ${row.language}
      AND newer.id <> ${row.id}
      AND ${windowAppliesOn(newerRef, asOf)}
      AND (
        ${versionSortKey(newerRef.validFrom)},
        newer.id
      ) > (
        ${versionSortKey(row.validFrom)},
        ${row.id}
      )
  )`;

const winningVersionOn = (row: LegislationVersionRow, day: SQLWrapper) =>
  sql<boolean>`(${windowAppliesOn(row, day)} AND ${isVersionOfWorkAt(row, day)})`;

const candidate = legislationVersionRowAt("candidate");

/** An expired winner disqualifies the whole Work even if only an older text matched. */
export const winnerClaimEnded = (
  row: LegislationVersionRow,
  day: SQLWrapper,
): SQL =>
  sql`EXISTS (
    SELECT 1 FROM legislation_documents AS candidate
    WHERE candidate.source_id = ${row.sourceId}
      AND candidate.eli = ${row.eli}
      AND candidate.language = ${row.language}
      AND ${claimExpiredOn(candidate, day)}
      AND ${winningVersionOn(candidate, day)}
  )`;

const INVALID_WINDOW_SQL = sql.raw(`'invalid-window'`);

/**
 * Whether the version's publisher window is inconsistent. It names no gap by
 * itself: a later version may answer, which `isInconsistentWindowGapAt` asks.
 */
export const hasInconsistentWindow = (
  ref: Pick<LegislationVersionRef, "disposition">,
): SQL => sql`(${ref.disposition} = ${INVALID_WINDOW_SQL})`;

/**
 * Whether this version is why a point-in-time read at `asOf` has no answer:
 * its publisher window is inconsistent, and it is the latest version of its
 * own `(source, eli, language)` that opened by then.
 *
 * Only versions of an applicable kind count on either side, so a promulgated
 * text opening the same day cannot hide the gap, and neither can a version in
 * another language. Withdrawn tombstones count on neither side.
 *
 * A version with no stated start (`missing-start`) cannot be placed in time.
 * It sorts below every dated version, as the listing orders it, so it names
 * the gap for exactly the dates by which no dated version of its language
 * had opened: for a Work holding only such versions, every date.
 *
 * Callers evaluate it only once no eligible version answers the date: it
 * explains an empty answer and must never replace a real one. It reads the
 * stored window and disposition only; nothing display-only feeds it.
 */
export const isInconsistentWindowGapAt = (
  row: LegislationVersionRow,
  asOf: SQLWrapper,
): SQL => {
  const later = legislationVersionRefAt("gap_later");
  return sql`(
  ${hasInconsistentWindow(row)}
  AND ${applicableKind(row)}
  AND ${openedBy(row, asOf)}
  AND NOT EXISTS (
    SELECT 1
      FROM legislation_documents AS gap_later
     WHERE gap_later.source_id = ${row.sourceId}
       AND gap_later.eli = ${row.eli}
       AND gap_later.language = ${row.language}
       AND gap_later.id <> ${row.id}
       AND ${applicableKind(later)}
       AND ${notWithdrawn(later)}
       AND ${openedBy(later, asOf)}
       AND (${versionSortKey(later.validFrom)}, gap_later.id)
         > (${versionSortKey(row.validFrom)}, ${row.id})
  )
)`;
};

const PROMULGATED_KIND_SQL = sql.raw(
  `'${"promulgated" satisfies LegislationExpressionKind}'`,
);

/**
 * Whether this version is the text a read at `asOf` falls back to for a Work
 * that holds no version of an applicable kind at all: its text as
 * promulgated, with an effective window covering the date.
 *
 * It is a fallback, not an applicable kind: the text is answered as the text
 * as promulgated, never as the text in force. A Work holding any version of
 * an applicable kind for the row's `(source, eli, language)`, withdrawn or
 * not, keeps its point-in-time answer, so a promulgated text beside a
 * consolidation never answers a date. Callers evaluate it only once no
 * eligible version answered.
 */
export const isPromulgatedOnlyTextAt = (
  row: LegislationVersionRow,
  asOf: SQLWrapper,
): SQL =>
  sql`(${promulgatedOnly(row)} AND ${openedBy(row, asOf)} AND ${stillOpenOn(row, asOf)})`;

export const promulgatedOnly = (row: LegislationVersionRow): SQL => {
  const sibling = legislationVersionRefAt("work_sibling");
  return sql`(
  ${row.kind} = ${PROMULGATED_KIND_SQL}
  AND ${row.disposition} = ${APPLICABLE_DISPOSITION_SQL}
  AND NOT EXISTS (
    SELECT 1
      FROM legislation_documents AS work_sibling
     WHERE work_sibling.source_id = ${row.sourceId}
       AND work_sibling.eli = ${row.eli}
       AND work_sibling.language = ${row.language}
       AND ${applicableKind(sibling)}
  )
)`;
};

/** An explicit publisher effect can label a wording only at its eligible opening. */
export const effectOpensVersion = (
  effectiveDate: string | null,
  version: LegislationExpressionEligibility & {
    versionValidFrom: string | null;
  },
): boolean =>
  effectiveDate !== null &&
  isEligibleLegislationExpression(version) &&
  effectiveDate === version.versionValidFrom;
