import { getColumns, getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { caseLawDecisionIdentifiers, caseLawDecisions } from "@/api/db/schema";
import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import {
  CASE_LAW_SEARCH_CANDIDATE_ROW_BOUND_CONSTRAINT,
  CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES,
  searchCandidateRowBytes,
} from "@/api/lib/case-law/search-candidate-row-bound-sql";
import {
  characterCount,
  columnWidth,
  fitsColumn,
} from "@/api/lib/db/column-width";

/** A bound a record's text exceeds: what it is, never the text itself. */
export type BulkRecordOverflow = {
  /** The column as `<table>.<column>`, or the constraint or index several share. */
  bound: string;
  unit: "characters" | "bytes";
  size: number;
  maximum: number;
};

/**
 * What `case_law_decisions_republished_ruling_idx` holds of a court and its
 * docket family key together, in bytes. The key is a `text` column, so only
 * the index bounds it: a B-tree tuple is refused over 2704 bytes, of which
 * 64 cover the index's country, id, headers and alignment. A key that fits
 * here fits the index on the key alone. PostgreSQL may compress a longer pair
 * into place; the check does not count on it.
 */
export const REPUBLISHED_RULING_INDEX = {
  name: "case_law_decisions_republished_ruling_idx",
  maxTextBytes: 2704 - 64,
} as const;

/**
 * The bounded columns a row's values do not fit. Reads the table's own
 * columns, so a column added to the row is checked with no change here.
 */
const overlongColumns = (
  table: PgTable,
  values: Readonly<Record<string, unknown>>,
): BulkRecordOverflow[] =>
  Object.entries(getColumns(table)).flatMap(([key, column]) => {
    const value = values[key];
    return typeof value !== "string" ||
      column.length === undefined ||
      fitsColumn(column, value)
      ? []
      : [
          {
            bound: `${getTableName(table)}.${column.name}`,
            unit: "characters",
            size: characterCount(value),
            maximum: columnWidth(column.length),
          },
        ];
  });

/**
 * Every storage bound a decision record's row and identifier rows exceed;
 * none when the chunk's insert can hold it. The record is never cut to fit.
 *
 * What the write derives instead of reading from the record fits by
 * construction: a slug is cut to its column (`fitCaseLawDecisionSlug`), a
 * corpus address is a pack key and digests of fixed length, and a judge's
 * name its columns cannot hold is left out on its own (`judgeNameStorage`).
 */
export const bulkRecordOverflows = ({
  row,
  identifierRows,
}: Pick<
  BulkDecisionRecord,
  "row" | "identifierRows"
>): BulkRecordOverflow[] => {
  const candidateBytes = searchCandidateRowBytes(row);
  // A row with no family key is not in the index.
  const rulingBytes =
    row.docketFamilyKey === null
      ? 0
      : Buffer.byteLength(row.court, "utf-8") +
        Buffer.byteLength(row.docketFamilyKey, "utf-8");
  return [
    ...overlongColumns(caseLawDecisions, row),
    ...identifierRows.flatMap((identifier) =>
      overlongColumns(caseLawDecisionIdentifiers, identifier),
    ),
    ...(candidateBytes <= CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES
      ? []
      : [
          {
            bound: CASE_LAW_SEARCH_CANDIDATE_ROW_BOUND_CONSTRAINT,
            unit: "bytes" as const,
            size: candidateBytes,
            maximum: CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES,
          },
        ]),
    ...(rulingBytes <= REPUBLISHED_RULING_INDEX.maxTextBytes
      ? []
      : [
          {
            bound: REPUBLISHED_RULING_INDEX.name,
            unit: "bytes" as const,
            size: rulingBytes,
            maximum: REPUBLISHED_RULING_INDEX.maxTextBytes,
          },
        ]),
  ];
};
