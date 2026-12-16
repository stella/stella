import { panic } from "better-result";
import { eq, type SQL, sql } from "drizzle-orm";

import {
  caseLawDecisionCitationStatsState,
  caseLawDecisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockDecisionCitationStats } from "@/api/lib/db/aggregate-lock";
import { logger } from "@/api/lib/observability/logger";

type CitationStatsTransaction = Pick<Transaction, "select"> & {
  execute: (query: SQL) => PromiseLike<unknown>;
};

/**
 * One decision per transaction: a recount then waits for no other decision
 * while it holds one, so no writer can wait on it in a circle.
 */
type CitationStatsOptions = {
  tx: CitationStatsTransaction;
  decisionId: SafeId<"caseLawDecision">;
};

/** Recount and compare only: absence of a completed projection is a typed pending result. */
export const compareDecisionCitationStats = async ({
  tx,
  decisionId,
}: CitationStatsOptions) => {
  await lockDecisionCitationStats({ tx, decisionId });
  const decision = caseLawDecisions;
  const state = caseLawDecisionCitationStatsState;
  const row = (
    await tx
      .select({
        projectionStatus: state.status,
        mismatchedBuckets: sql<number>`CASE WHEN ${state.status} = 'exact' THEN (
      WITH expected AS MATERIALIZED (SELECT * FROM recount_decision_citation_stats(${decision.id})),
      actual AS MATERIALIZED (SELECT * FROM case_law_decision_citation_stats WHERE decision_id = ${decision.id}),
      differences AS (
        (SELECT * FROM expected EXCEPT SELECT * FROM actual)
        UNION ALL (SELECT * FROM actual EXCEPT SELECT * FROM expected)
      ) SELECT count(*)::integer FROM differences
    ) ELSE 0 END`,
      })
      .from(decision)
      .leftJoin(state, eq(state.decisionId, decision.id))
      .where(eq(decision.id, decisionId))
      .limit(1)
  ).at(0);
  if (row === undefined) {
    return { status: "deleted" as const, decisionId };
  }
  switch (row.projectionStatus) {
    case null:
    case "pending":
      return { status: "pending" as const, decisionId };
    case "exact":
      return row.mismatchedBuckets === 0
        ? { status: "consistent" as const, decisionId }
        : {
            status: "drift" as const,
            decisionId,
            mismatchedBuckets: row.mismatchedBuckets,
          };
    default: {
      row.projectionStatus satisfies never;
      return panic(
        `Unhandled citation stats status: ${String(row.projectionStatus)}`,
      );
    }
  }
};

/** Initial online backfill and explicit repairs share the same atomic rebuild. */
export const refreshDecisionCitationStats = async ({
  tx,
  decisionId,
}: CitationStatsOptions) => {
  await lockDecisionCitationStats({ tx, decisionId });
  // Selected from the table, so a decision deleted since is left alone.
  await tx.execute(sql`
    SELECT refresh_decision_citation_stats(id) FROM case_law_decisions
    WHERE id = ${decisionId}::uuid
  `);
};

type ReconcileCitationStatsOptions = CitationStatsOptions & {
  mode: "compare" | "repair";
};

/** The caller supplies one transaction; a repair always reports the observed drift first. */
export const reconcileDecisionCitationStats = async ({
  tx,
  decisionId,
  mode,
}: ReconcileCitationStatsOptions) => {
  const result = await compareDecisionCitationStats({ tx, decisionId });
  if (result.status !== "drift") {
    return result;
  }
  logger.error("case_law.citation_stats.drift", {
    decisionId: result.decisionId,
    mismatchedBuckets: result.mismatchedBuckets,
    mode,
  });
  if (mode === "repair") {
    await refreshDecisionCitationStats({ tx, decisionId });
  }
  return result;
};
