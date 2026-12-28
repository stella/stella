/**
 * PostgreSQL needs UPDATE on a table for every row-locking clause, FOR KEY
 * SHARE included. A row aggregate names the role whose transactions take it:
 * "application" rows are locked in transactions on the application role,
 * "owner" rows only in owner transactions, because the application role
 * cannot lock them. The privilege census test holds both to the grants, and
 * taking an "owner" row on the application role panics. The owner may take
 * every row, so "application" rows are not refused to it.
 */
export type AggregateLockHolder = "application" | "owner";

export type AggregateLockDefinition =
  | { rank: number; kind: "advisory" }
  | { rank: number; kind: "row"; holder: AggregateLockHolder };
