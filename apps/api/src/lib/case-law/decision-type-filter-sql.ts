import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import { DECISION_TYPE_KIND_OTHER } from "@stll/api-contract/case-law-decision-types";

import {
  decisionTypeFilter,
  decisionTypeKeysOf,
  decisionTypeKindsByKey,
  JURISDICTION_DECISION_TYPE_KINDS,
} from "@/api/lib/case-law/decision-type-kind";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

/**
 * A stored decision type's canonical kind, as the database computes it: the
 * same key table `decisionTypeKind` reads, folded by the database's own
 * `lower()`. The facet groups by this expression and the filter compares
 * against it, so a bucket's count and the rows its filter returns are one
 * derivation.
 */
export const decisionTypeKindSql = (
  column: SQLWrapper,
  country?: string,
): SQL =>
  sql`(${sqlCaseFragment({
    operand: sql`lower(${column})`,
    branches: [...decisionTypeKindsByKey(country)].map(
      ([key, kind]) => sql`WHEN ${key}::text THEN ${kind}::text`,
    ),
    fallback: sql`${DECISION_TYPE_KIND_OTHER}::text`,
  })})`;

/**
 * Rows whose decision type answers a request's `decisionType`: a canonical
 * kind, a stated filter alias that selects the whole kind, or a literal
 * spelling under the same case folding.
 */
export const decisionTypeFilterSql = (
  column: SQLWrapper,
  requested: string,
  country?: string | SQLWrapper,
): SQL => {
  const filter = decisionTypeFilter(requested);
  switch (filter.type) {
    case "kind": {
      const kind =
        country === undefined || typeof country === "string"
          ? decisionTypeKindSql(column, country)
          : sqlCaseFragment({
              branches: Object.entries(
                JURISDICTION_DECISION_TYPE_KINDS,
              ).flatMap(([jurisdiction, kinds]) =>
                Object.entries(kinds).map(
                  ([key, value]) =>
                    sql`WHEN ${country} = ${jurisdiction} AND lower(${column}) = ${key}::text THEN ${value}::text`,
                ),
              ),
              fallback: decisionTypeKindSql(column),
            });
      return sql`(${column} IS NOT NULL AND ${kind} = ${filter.kind}::text)`;
    }
    case "stated":
      return sql`lower(${column}) = lower(${filter.stated})`;
    default:
      filter satisfies never;
      return panic(`Unhandled decision type filter: ${String(filter)}`);
  }
};

/**
 * The `lower()` values a request's `decisionType` admits, each one ordered
 * range of an index on `lower(decision_type)`: a kind's keys, or the stated
 * value. Together they admit exactly the rows `decisionTypeFilterSql` does.
 * Null for the catch-all kind, which admits every value no kind claims and so
 * has no ranges to name.
 */
export const decisionTypeKeysSql = (
  requested: string,
  country?: string,
): SQL[] | null => {
  const filter = decisionTypeFilter(requested);
  switch (filter.type) {
    case "kind":
      return filter.kind === DECISION_TYPE_KIND_OTHER
        ? null
        : decisionTypeKeysOf(filter.kind, country).map(
            (key) => sql`${key}::text`,
          );
    case "stated":
      return [sql`lower(${filter.stated})`];
    default:
      filter satisfies never;
      return panic(`Unhandled decision type filter: ${String(filter)}`);
  }
};

/** A stored decision type folded to its key, as the type index stores it. */
export const decisionTypeFoldedSql = (column: SQLWrapper): SQL =>
  sql`lower(${column})`;

/** Rows whose decision type folds to one admitted key. */
export const decisionTypeKeySql = (column: SQLWrapper, key: SQL): SQL =>
  sql`${decisionTypeFoldedSql(column)} = ${key}`;
