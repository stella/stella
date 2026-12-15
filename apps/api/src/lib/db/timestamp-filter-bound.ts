import { panic } from "better-result";
import { gt, gte, lt, lte, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import type { Temporal } from "@stll/time";

type TimestampFilterBound =
  | { type: "audit-filter"; validatedIsoTimestamp: string }
  | { type: "usage-window"; instant: Temporal.Instant };

type TimestampFilterOperator = "gt" | "gte" | "lt" | "lte";

/**
 * Preserve millisecond filter cutoffs while comparing stored timestamps at
 * database precision. Row-derived positions use the cursor codec.
 */
export const compareTimestampFilterBound = (
  column: AnyPgColumn<{ data: Date }>,
  operator: TimestampFilterOperator,
  bound: TimestampFilterBound,
) => {
  const timestamp =
    bound.type === "audit-filter"
      ? new Date(bound.validatedIsoTimestamp).toISOString()
      : bound.instant.toString({ smallestUnit: "millisecond" });
  const cutoff = sql`${timestamp}::timestamptz`;
  switch (operator) {
    case "gt":
      return gt(column, cutoff);
    case "gte":
      return gte(column, cutoff);
    case "lt":
      return lt(column, cutoff);
    case "lte":
      return lte(column, cutoff);
    default:
      operator satisfies never;
      return panic("Unhandled timestamp filter operator");
  }
};
