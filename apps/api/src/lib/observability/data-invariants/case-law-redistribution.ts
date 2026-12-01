import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  DECISION_SOURCE_REDISTRIBUTION,
  type DecisionSourceRedistribution,
  decisionSourceRedistributionFor,
} from "@/api/lib/case-law/redistribution-sql";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  DATA_INVARIANT_ID,
  type DataInvariant,
  type DataInvariantFinding,
  judgeDataInvariant,
} from "@/api/lib/observability/data-invariants/invariant";

/** The index the counts read: each source's decisions mirrored withheld. */
export const SOURCE_WITHHELD_INDEX = "case_law_decisions_source_withheld_idx";

/** A bound on one check's statements; the counts are index ranges. */
export const REDISTRIBUTION_INVARIANT_STATEMENT_TIMEOUT_MS = 30_000;

/**
 * One transaction per check: it sets its own statement timeout before it
 * reads, so a check that would read more than its index ranges stops there.
 */
export type RedistributionInvariantDb = <T>(
  read: (tx: Pick<Transaction, "select" | "execute">) => Promise<T>,
) => Promise<T>;

const WITHHELD = sql.raw(`'${DECISION_SOURCE_REDISTRIBUTION.withheld}'`);

/** A source's decisions the mirror holds as withheld: a range of the withheld index. */
const withheldDecisionsSql = sql`(
  SELECT count(*)
  FROM ${caseLawDecisions}
  WHERE ${caseLawDecisions.sourceId} = ${caseLawSources.id}
    AND ${caseLawDecisions.sourceRedistribution} = ${WITHHELD}
)`;

/** All of a source's decisions: a range of its `(source_id, id)` index. */
const allDecisionsSql = sql`(
  SELECT count(*)
  FROM ${caseLawDecisions}
  WHERE ${caseLawDecisions.sourceId} = ${caseLawSources.id}
)`;

const readinessSchema = v.object({ ready: v.boolean() });

/**
 * Whether the withheld index can serve the counts. Until the online phase
 * has built it, an allowed source's count would read the whole table.
 */
const withheldIndexReady = async (
  tx: Pick<Transaction, "execute">,
): Promise<boolean> =>
  v.parse(
    readinessSchema,
    executedRows(
      await tx.execute(sql`
        SELECT coalesce((
          SELECT index_state.indisvalid AND index_state.indisready
          FROM pg_catalog.pg_index AS index_state
          WHERE index_state.indexrelid = to_regclass(${`public.${SOURCE_WITHHELD_INDEX}`})
        ), false) AS ready
      `),
    ).at(0),
  ).ready;

type MirrorCheck<Reason extends string, Id> = {
  id: Id;
  severity: "critical" | "warning";
  /** The policy of the sources this check judges. */
  policy: DecisionSourceRedistribution;
  reason: Reason;
  /** A settled source's decisions that disagree with that policy. */
  mismatchedSql: ReturnType<typeof sql>;
};

const mirrorInvariant =
  <
    Reason extends string,
    Id extends (typeof DATA_INVARIANT_ID)[keyof typeof DATA_INVARIANT_ID],
  >(
    check: MirrorCheck<Reason, Id>,
  ) =>
  ({
    db,
    statementTimeoutMs = REDISTRIBUTION_INVARIANT_STATEMENT_TIMEOUT_MS,
  }: {
    db: RedistributionInvariantDb;
    statementTimeoutMs?: number;
  }): DataInvariant<Reason, Id> => ({
    id: check.id,
    owner: "case-law-ingestion",
    severity: check.severity,
    check: async () =>
      await db(async (tx) => {
        await tx.execute(
          sql`SELECT set_config('statement_timeout', ${`${String(statementTimeoutMs)}ms`}, true)`,
        );
        if (!(await withheldIndexReady(tx))) {
          return { status: "skipped", reason: "not-ready" } as const;
        }
        // Per source the mirror has settled (its mirrored epoch is its
        // epoch); a source still owed a walk is in progress, not judged.
        const rows = await tx
          .select({
            sourceId: caseLawSources.id,
            mismatched: sql<number>`${check.mismatchedSql}`.mapWith(Number),
          })
          .from(caseLawSources)
          .where(
            and(
              eq(
                caseLawSources.redistributionMirroredEpoch,
                caseLawSources.redistributionEpoch,
              ),
              sql`${decisionSourceRedistributionFor(caseLawSources.descriptor)} = ${sql.raw(`'${check.policy}'`)}`,
            ),
          );
        const findings: DataInvariantFinding<Reason>[] = rows
          .filter(({ mismatched }) => mismatched > 0)
          .map(({ sourceId, mismatched }) => ({
            target: String(sourceId),
            reason: check.reason,
            observed: mismatched,
            expected: "0 decisions disagreeing with the settled source policy",
          }));
        return judgeDataInvariant(rows.length, findings);
      }),
  });

/**
 * A settled source that allows redistribution holds no decision still
 * mirrored withheld. One that does is missing from the public listing: a
 * writer whose snapshot predates a grant, or an epoch recorded without a
 * walk, left it. The count is a range of the withheld index, normally empty.
 */
export const caseLawRedistributionUnlistedInvariant = mirrorInvariant({
  id: DATA_INVARIANT_ID.caseLawRedistributionUnlisted,
  severity: "critical",
  policy: DECISION_SOURCE_REDISTRIBUTION.allowed,
  reason: "unlisted-after-grant",
  mismatchedSql: withheldDecisionsSql,
});

/**
 * A settled source that withholds redistribution holds no decision mirrored
 * allowed. One that does sits in the listing indexes, but readers still join
 * the source's own policy, so none is served: a warning. The count is the
 * source's own `(source_id, id)` range less its withheld range, so this reads
 * the size of the sources that withhold redistribution.
 */
export const caseLawRedistributionWithheldListedInvariant = mirrorInvariant({
  id: DATA_INVARIANT_ID.caseLawRedistributionWithheldListed,
  severity: "warning",
  policy: DECISION_SOURCE_REDISTRIBUTION.withheld,
  reason: "listed-for-withheld-source",
  mismatchedSql: sql`${allDecisionsSql} - ${withheldDecisionsSql}`,
});
