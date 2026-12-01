import { eq, sql } from "drizzle-orm";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import {
  DECISION_SOURCE_REDISTRIBUTION,
  decisionSourceRedistributionFor,
} from "@/api/lib/case-law/redistribution-sql";
import {
  DATA_INVARIANT_ID,
  type DataInvariant,
  type DataInvariantFinding,
  type DataInvariantReadDb,
  judgeDataInvariant,
} from "@/api/lib/observability/data-invariants/invariant";

type RedistributionMirrorReason =
  "unlisted-after-grant" | "listed-for-withheld-source";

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

/**
 * Per source the mirror has settled (its mirrored epoch is its epoch), the
 * policy the source states and the decisions whose mirrored value disagrees
 * with it. A source still owed a walk is in progress and not judged.
 *
 * An allowed source should hold no withheld decision: those are counted on
 * the withheld index, normally an empty range. A withheld source should hold
 * nothing else: its decisions are counted on its own index, less the withheld
 * ones, so the read is the size of the sources that withhold redistribution.
 */
const readSettledMismatches = async (db: DataInvariantReadDb) => {
  const policy = decisionSourceRedistributionFor(caseLawSources.descriptor);
  return await db(
    async (tx) =>
      await tx
        .select({
          sourceId: caseLawSources.id,
          policy: sql<string>`${policy}`,
          mismatched: sql<number>`(CASE WHEN ${policy} = ${WITHHELD}
            THEN ${allDecisionsSql} - ${withheldDecisionsSql}
            ELSE ${withheldDecisionsSql} END)`.mapWith(Number),
        })
        .from(caseLawSources)
        .where(
          eq(
            caseLawSources.redistributionMirroredEpoch,
            caseLawSources.redistributionEpoch,
          ),
        ),
  );
};

/**
 * Every settled source's decisions mirror its redistribution policy. Two
 * ways they can disagree, both left by a write the mirror's walk could not
 * see:
 * - `unlisted-after-grant`: a source now allows redistribution but holds
 *   decisions still mirrored withheld (a writer whose snapshot predates the
 *   grant, or an epoch recorded without a walk). They are missing from the
 *   public listing.
 * - `listed-for-withheld-source`: a source withholds redistribution but holds
 *   decisions mirrored allowed. Readers still join the source's own policy,
 *   so none is served, but the listing indexes hold them.
 * Each finding is the source and how many of its decisions disagree.
 */
export const caseLawRedistributionMirrorInvariant = ({
  db,
}: {
  db: DataInvariantReadDb;
}): DataInvariant<
  RedistributionMirrorReason,
  typeof DATA_INVARIANT_ID.caseLawRedistributionMirror
> => ({
  id: DATA_INVARIANT_ID.caseLawRedistributionMirror,
  owner: "case-law-ingestion",
  severity: "critical",
  check: async () => {
    const rows = await readSettledMismatches(db);
    const findings: DataInvariantFinding<RedistributionMirrorReason>[] = rows
      .filter(({ mismatched }) => mismatched > 0)
      .map(({ sourceId, policy, mismatched }) => ({
        target: String(sourceId),
        reason:
          policy === DECISION_SOURCE_REDISTRIBUTION.withheld
            ? "listed-for-withheld-source"
            : "unlisted-after-grant",
        observed: mismatched,
        expected: "0 decisions disagreeing with the settled source policy",
      }));
    return judgeDataInvariant(rows.length, findings);
  },
});
