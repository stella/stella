import { panic } from "better-result";
import type { SQLWrapper } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { decisionResolutionSnapshotSql } from "@/api/lib/case-law/decision-resolution-write";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

const dialect = new PgDialect();

const PROBE_ID = "00000000-0000-4000-8000-000000000000";
const snapshotQuery = dialect.sqlToQuery(
  decisionResolutionSnapshotSql([brandPersistedCaseLawDecisionId(PROBE_ID)]),
);
const declaredIdsParam = snapshotQuery.params.indexOf(PROBE_ID);

/**
 * What a scripted transaction double answers for the resolution snapshot
 * (`decisionResolutionSnapshotSql`): one row per declared decision, as a
 * database does, each absent and read as the ingestion role. The double
 * reports the same state before and after a write, so the write changes
 * nothing citation resolution reads and invalidates nothing. A suite that
 * asserts invalidation runs on a real database instead.
 *
 * `undefined` for any other statement.
 */
export const unchangedDecisionResolutionSnapshot = (
  statement: SQLWrapper | string,
): Record<string, unknown>[] | undefined => {
  if (typeof statement === "string") {
    return undefined;
  }
  const query = dialect.sqlToQuery(statement.getSQL());
  if (query.sql !== snapshotQuery.sql) {
    return undefined;
  }
  const declared = query.params[declaredIdsParam];
  return typeof declared === "string"
    ? declared
        .split(",")
        .map((id) => ({ id, ingestion_role: true, present: false }))
    : panic("The resolution snapshot names no declared decisions");
};

const TIMEOUTS_READ =
  /\bcurrent_setting\('statement_timeout'\) AS statement_timeout\b/u;

/**
 * A double's `execute` for raw statements that change nothing: the
 * resolution snapshot as `unchangedDecisionResolutionSnapshot` answers it,
 * the transaction's timeouts as unset (a deadline the snapshot captures and
 * restores), no rows for anything else.
 */
export const executeChangingNothing = async (
  statement: SQLWrapper | string,
): Promise<Record<string, unknown>[]> => {
  const text =
    typeof statement === "string"
      ? statement
      : dialect.sqlToQuery(statement.getSQL()).sql;
  if (TIMEOUTS_READ.test(text)) {
    return [{ statement_timeout: "0", lock_timeout: "0" }];
  }
  return await Promise.resolve(
    unchangedDecisionResolutionSnapshot(statement) ?? [],
  );
};
