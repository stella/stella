import { type SQL, sql, type SQLWrapper } from "drizzle-orm";

// Match Drizzle's and/or rendering without passing a condition list as call arguments.
const combinePredicates = (
  conditions: readonly (SQLWrapper | undefined)[],
  separator: SQL,
): SQL | undefined => {
  const defined = conditions.filter((condition) => condition !== undefined);
  if (defined.length === 0) {
    return undefined;
  }
  if (defined.length === 1) {
    return sql.join(defined);
  }
  return sql`((${sql.join(defined, separator)}))`;
};

export const allOf = (
  conditions: readonly (SQLWrapper | undefined)[],
): SQL | undefined => combinePredicates(conditions, sql`) and (`);

export const anyOf = (
  conditions: readonly (SQLWrapper | undefined)[],
): SQL | undefined => combinePredicates(conditions, sql`) or (`);
