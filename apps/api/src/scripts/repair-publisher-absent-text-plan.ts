import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  DECISION_TEXT_ABSENCE_METADATA_KEY,
  DECISION_TEXT_FIELD_KEYS,
  TEXT_ABSENCE_REASON,
} from "@stll/api-contract/case-law-text-field";

import { caseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  storedDecisionTextAbsenceEntriesSql,
  storedDecisionTextAbsenceValidSql,
} from "@/api/lib/case-law/decision-text-sql";
import { PUBLISHER_SUMMARY_SOURCES } from "@/api/lib/case-law/publisher-summary";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedCaseLawSourceId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The reading behind `repair-publisher-absent-text.ts`, apart from the script
 * so it can be run against a database in a test.
 *
 * Both the keys the repair looks at and the sentences it recognises are
 * derived, never listed here: the keys come from the publisher-summary source
 * list the read path itself walks, the sentences from the adapters' own
 * declarations. A source that starts printing a new sentence, or a
 * jurisdiction whose summary key is added to the read path, is covered by this
 * repair without anybody remembering to extend it.
 *
 * Every reading below takes the markers of one adapter, because a marker is
 * only absence for the source that prints it: stripping a sentence from a
 * source whose adapter does not read it would be undone by the next crawl.
 */

/**
 * The metadata keys a publisher's own prose is read from. List-shaped sources
 * are left out on purpose: a marker is a sentence a source prints in place of
 * prose, and none is observed inside a keyword list.
 */
const PUBLISHER_TEXT_METADATA_KEYS = DECISION_TEXT_FIELD_KEYS.filter((key) =>
  PUBLISHER_SUMMARY_SOURCES.some(
    (source) =>
      source.kind === "headnote" &&
      source.origin === "metadata" &&
      source.key === key,
  ),
);

const textArray = (values: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

const PUBLISHER_TEXT_KEYS_SQL = textArray(PUBLISHER_TEXT_METADATA_KEYS);
const DECISION_TEXT_KEYS_SQL = textArray(DECISION_TEXT_FIELD_KEYS);

/**
 * The publisher-summary keys of one row whose value is one of the given
 * markers, as an expression over a metadata column named by the caller.
 *
 * `btrim(regexp_replace(…))` is `absentTextComparison` in SQL, and the database
 * test holds the two readings to the same answer over the same stored values.
 * `->>` renders a non-string value as text where the TypeScript reading skips
 * it, which changes nothing here: no number or array renders as one of the
 * sentences.
 */
const absentPublisherTextKeys = (
  metadata: SQL,
  markers: readonly string[],
): SQL => {
  const entries = sql.raw("absence_entries.entries");
  return sql`(
    SELECT coalesce(
             array_agg(candidate.key ORDER BY candidate.ordinality),
             ARRAY[]::text[]
           )
      FROM (
        SELECT absence_entries.entries,
               ${storedDecisionTextAbsenceValidSql(metadata, entries)} AS valid
          FROM (
            SELECT ${storedDecisionTextAbsenceEntriesSql(metadata)} AS entries
          ) AS absence_entries
      ) AS absence_state
      CROSS JOIN unnest(${PUBLISHER_TEXT_KEYS_SQL})
           WITH ORDINALITY AS candidate(key, ordinality)
     WHERE absence_state.valid
       AND btrim(
             regexp_replace(${metadata} ->> candidate.key, '\\s+', ' ', 'g')
           ) = ANY(${textArray(markers)})
  )`;
};

/** Where a walk of one source stands: the last row a page examined. */
export type AbsentTextCursor = {
  /**
   * The row's `created_at` as the database rendered it, at the microsecond
   * precision the column stores. Never a date object: milliseconds are not
   * enough to page inside one.
   */
  createdAt: string;
  id: SafeId<"caseLawDecision">;
};

/** What one page of the walk examined, and which of it needs repairing. */
export type AbsentTextPage = {
  /** Ids on this page whose publisher text is one of the source's markers. */
  ids: SafeId<"caseLawDecision">[];
  /** Rows the page examined, matching or not. Zero ends the walk. */
  scanned: number;
  /** Where the next page starts, or null when the source is exhausted. */
  cursor: AbsentTextCursor | null;
};

/** The sources a walk owns, looked up once by the adapters that declare a marker. */
export const absentTextSourcesStatement = (
  adapterKeys: readonly string[],
): SQL =>
  adapterKeys.length === 0
    ? sql`SELECT id, adapter_key FROM case_law_sources WHERE false`
    : sql`
        SELECT id, adapter_key
          FROM case_law_sources
         WHERE adapter_key = ANY(${textArray(adapterKeys)})
      `;

/** One source a walk visits, with the markers its adapter declares. */
export type AbsentTextSource = {
  adapterKey: string;
  sourceId: SafeId<"caseLawSource">;
};

const requiredString = (value: unknown, column: string): string => {
  if (typeof value !== "string") {
    return panic(`absent-text page column ${column} is not a string`);
  }
  return value;
};

export const parseAbsentTextSources = (
  rows: readonly unknown[],
): AbsentTextSource[] =>
  rows.map((row) => {
    if (!isRecord(row)) {
      return panic(`Unreadable case-law source row: ${JSON.stringify(row)}`);
    }
    return {
      adapterKey: requiredString(row["adapter_key"], "adapter_key"),
      sourceId: brandPersistedCaseLawSourceId(requiredString(row["id"], "id")),
    };
  });

/**
 * One page of a walk of a source, and whichever of its rows carry one of that
 * source's markers under a publisher-summary key.
 *
 * The bound is on rows examined, not on rows matched, and that is the whole
 * point. The population thins out as a repair proceeds, so a statement whose
 * `LIMIT` counts matches scans forward until it finds them — and the last such
 * statement, with no matches left to find, reads every remaining row of the
 * source and is cancelled by the lane's statement timeout. Here the page takes
 * a fixed number of rows in index order and the marker predicate runs over
 * those rows alone, so every statement of the walk costs the same bounded
 * amount whatever the data holds.
 *
 * The order is the source's own cursor index (`source_id, created_at, id`), so
 * a page is an index range rather than a sort of everything the source holds.
 * The primary key would have been the obvious cursor and the wrong one: it is
 * random per row, so ordering by it reads the whole partition before serving
 * the first page.
 *
 * The bound comes back on every row, including on a page that matched nothing,
 * because a page that advances no cursor is a walk that never ends. A source
 * with no rows past the cursor returns nothing at all, which is the one way
 * the walk finishes.
 *
 * The cursor timestamp is rendered `::text` by the database rather than carried
 * as a driver value: `created_at` holds microseconds, a JavaScript date holds
 * milliseconds, and a cursor rounded down to the millisecond re-reads every row
 * that shares it — at a page boundary inside one millisecond, forever. The text
 * goes back in as `::timestamptz`, so the comparison is made at the precision
 * the column is stored in.
 *
 * A report and an apply read this same statement, so what a run says it would
 * change is what a run with `--apply` changes.
 */
export const selectAbsentTextPageStatement = ({
  after,
  markers,
  pageSize,
  sourceId,
}: {
  after: AbsentTextCursor | null;
  markers: readonly string[];
  pageSize: number;
  sourceId: SafeId<"caseLawSource">;
}): SQL =>
  // sql-perf-allow: bounded by source cursor page LIMIT pageSize before count over page
  sql`
  WITH page AS (
    SELECT d.id, d.created_at, d.metadata
      FROM case_law_decisions d
     WHERE d.source_id = ${sourceId}::uuid
       ${
         after === null
           ? sql``
           : sql`AND (d.created_at, d.id) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`
       }
     ORDER BY d.created_at, d.id
     LIMIT ${pageSize}
  ),
  bound AS (
    SELECT created_at, id, (SELECT count(*) FROM page)::int AS scanned
      FROM page
     ORDER BY created_at DESC, id DESC
     LIMIT 1
  )
  SELECT b.created_at::text AS cursor_created_at,
         b.id AS cursor_id,
         b.scanned AS scanned,
         p.id AS match_id
    FROM bound b
    LEFT JOIN page p
      ON cardinality(${
        markers.length === 0
          ? sql`ARRAY[]::text[]`
          : absentPublisherTextKeys(sql`p.metadata`, markers)
      }) > 0
`;

/**
 * A page read back from a driver result that is untyped by construction.
 *
 * An empty result is the end of the walk; anything else states the bound on
 * every row, so the first row is enough to read it from.
 */
export const parseAbsentTextPage = (
  rows: readonly unknown[],
): AbsentTextPage => {
  const first = rows.at(0);
  if (first === undefined) {
    return { ids: [], scanned: 0, cursor: null };
  }
  if (!isRecord(first) || typeof first["scanned"] !== "number") {
    return panic(`Unreadable absent-text page: ${JSON.stringify(first)}`);
  }
  const cursor: AbsentTextCursor = {
    createdAt: requiredString(first["cursor_created_at"], "cursor_created_at"),
    id: brandPersistedCaseLawDecisionId(
      requiredString(first["cursor_id"], "cursor_id"),
    ),
  };

  const ids: SafeId<"caseLawDecision">[] = [];
  for (const row of rows) {
    if (!isRecord(row) || row["match_id"] === null) {
      continue;
    }
    ids.push(
      brandPersistedCaseLawDecisionId(
        requiredString(row["match_id"], "match_id"),
      ),
    );
  }

  return { ids, scanned: first["scanned"], cursor };
};

/**
 * A row still carrying one of the given markers, for the write's own re-check
 * against the row as it stands rather than as a page read it.
 */
export const carriesAbsentPublisherText = (markers: readonly string[]): SQL =>
  markers.length === 0
    ? sql`false`
    : sql`cardinality(${absentPublisherTextKeys(
        sql`${caseLawDecisions.metadata}`,
        markers,
      )}) > 0`;

/**
 * The row's metadata with marker keys represented as declared absences.
 *
 * The raw keys are removed and a typed sidecar records why each one is absent.
 * Existing absence entries are retained.
 */
export const publisherPlaceholderMetadata = (
  markers: readonly string[],
): SQL<Record<string, unknown>> => {
  const entries = sql.raw("repair_state.entries");
  const keys = sql.raw("repair_state.keys");
  // sql-perf-allow: changes every row it writes: the repair's WHERE requires the marker keys this removes.
  return sql`(
    SELECT jsonb_set(
             ${caseLawDecisions.metadata} - ${keys},
             ARRAY[${DECISION_TEXT_ABSENCE_METADATA_KEY}]::text[],
             (
               SELECT jsonb_agg(
                        combined.entry
                        ORDER BY array_position(
                          ${DECISION_TEXT_KEYS_SQL},
                          combined.entry ->> 'field'
                        )
                      )
                 FROM (
                   SELECT existing.entry
                     FROM jsonb_array_elements(${entries}) AS existing(entry)
                   UNION ALL
                   SELECT jsonb_build_object(
                            'field', marked.key,
                            'reason', ${TEXT_ABSENCE_REASON.PUBLISHER_PLACEHOLDER}::text
                          )
                     FROM unnest(${keys}) AS marked(key)
                    WHERE NOT ${entries} @> jsonb_build_array(
                      jsonb_build_object('field', marked.key)
                    )
                 ) AS combined(entry)
             ),
             true
           )
      FROM (
        SELECT ${absentPublisherTextKeys(
          sql`${caseLawDecisions.metadata}`,
          markers,
        )} AS keys,
               ${storedDecisionTextAbsenceEntriesSql(
                 sql`${caseLawDecisions.metadata}`,
               )} AS entries
      ) AS repair_state
  )`;
};
