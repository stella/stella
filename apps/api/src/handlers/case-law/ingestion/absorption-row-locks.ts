/**
 * The rows one absorption reads and writes, and the one lock it takes on them.
 *
 * An absorption writes the row's record, moves the rows that name the row,
 * and the database checks the decision it goes into
 * (`case_law_decision_absorption_one_hop`). A writer that took one of these
 * after another would hold a later id while it waits for an earlier one, and
 * an erasure or a removal working through the same rows in id order would
 * wait for it in turn. So every absorption names all of them here first, and
 * takes them in one statement, in id order, each in the strongest mode any
 * later statement of the transaction needs.
 */
import { panic } from "better-result";
import { eq, inArray, or, sql } from "drizzle-orm";

import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  absorbedAnchorPrefix,
  DECISION_ABSORBED_ROWS_MAX,
  decisionAbsorbedIntoSql,
  decisionAbsorptionSql,
  readDecisionAbsorption,
} from "@/api/lib/case-law/decision-absorption";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  judgmentsReservedForSql,
  rowsReservedInSql,
} from "@/api/lib/legal-search/withdrawal-hold-store";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

type AbsorptionTarget = {
  decisionId: SafeId<"caseLawDecision">;
  outerAnchorPrefix: string;
};

/**
 * Where a supplement of `judgmentId` is read: the judgment, or the decision
 * the judgment itself went into, with the prefix the judgment's anchors take
 * there. A record names that last decision, so one hop always opens it.
 */
export const absorptionTargetOf = async (
  tx: Pick<Transaction, "select">,
  judgmentId: SafeId<"caseLawDecision">,
): Promise<AbsorptionTarget> => {
  const judgment = (
    await tx
      .select({ absorption: decisionAbsorptionSql(caseLawDecisions.metadata) })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, judgmentId))
      .limit(1)
  ).at(0);
  const absorption = readDecisionAbsorption(judgment?.absorption);
  return absorption === null
    ? { decisionId: judgmentId, outerAnchorPrefix: "" }
    : {
        decisionId: absorption.decisionId,
        outerAnchorPrefix: absorbedAnchorPrefix(absorption),
      };
};

/** The absorbed rows that name one of two decisions. */
const rowsNamingEither = (
  tx: Pick<Transaction, "select">,
  decisionIds: readonly [SafeId<"caseLawDecision">, SafeId<"caseLawDecision">],
) => {
  const namedBy = decisionAbsorbedIntoSql(caseLawDecisions.metadata);
  return tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(or(...decisionIds.map((id) => eq(namedBy, id))));
};

/**
 * Every decision a supplement of `judgmentId` ends up in, in id order: the
 * judgment, and, for each one that is absorbed or whose absorption is pending,
 * the decision that one goes into.
 */
export const absorptionDestinations = async (
  tx: Pick<Transaction, "select">,
  judgmentId: SafeId<"caseLawDecision">,
): Promise<readonly SafeId<"caseLawDecision">[]> => {
  const read = await readBounded(
    tx
      .select({ id: sql<string>`destination.id` })
      .from(
        sql`(
          WITH RECURSIVE reached (id) AS (
            SELECT ${judgmentId}::uuid
            UNION
            SELECT onward.id
              FROM reached
              CROSS JOIN LATERAL (
                SELECT ${decisionAbsorbedIntoSql(caseLawDecisions.metadata)}::uuid AS id
                  FROM ${caseLawDecisions}
                 WHERE ${caseLawDecisions.id} = reached.id
                   AND ${decisionAbsorbedIntoSql(caseLawDecisions.metadata)} IS NOT NULL
                UNION ALL
                ${judgmentsReservedForSql(sql`reached.id`)}
              ) onward
          )
          SELECT reached.id FROM reached
        ) AS destination`,
      )
      .orderBy(sql`destination.id`),
    DECISION_ABSORBED_ROWS_MAX,
  );
  return read.type === "overflow"
    ? panic("A supplement ends up in more decisions than one takes rows")
    : read.rows.map(({ id }) => brandPersistedCaseLawDecisionId(id));
};

/** Why an absorption is refused a place, or null when it has one. */
export type AbsorptionPlaceRefusal =
  /** A destination is gone, or is the row itself: there is nowhere to go. */
  | "no-destination"
  /** A destination went elsewhere before it was locked; ask again. */
  | "moved"
  /** A destination takes no more rows (`DECISION_ABSORBED_ROWS_MAX`). */
  | "full";

/**
 * Whether every decision a row ends up in has a place for it. Taken places
 * are the rows absorbed into the decision and the rows whose pending
 * absorption will bring them there, each with the rows that go along with it;
 * the row counts with its own. Asked in the transaction that records the
 * row's hold, which takes the place, and under the locks of the row and of
 * every destination. Any other absorption that would take a place in one of
 * them holds the same lock, so a place given here is still free at the
 * absorption's last write. `ABSORBED_ROWS_MAX_CONSTRAINT` holds every other
 * writer to the bound.
 */
export const absorptionPlaceRefusal = async (
  tx: Pick<Transaction, "select">,
  {
    rowId,
    judgmentId,
    destinations,
  }: {
    rowId: SafeId<"caseLawDecision">;
    judgmentId: SafeId<"caseLawDecision">;
    /** `absorptionDestinations` as read before the lock, locked now. */
    destinations: readonly SafeId<"caseLawDecision">[];
  },
): Promise<AbsorptionPlaceRefusal | null> => {
  const now = await absorptionDestinations(tx, judgmentId);
  if (now.join(",") !== destinations.join(",")) {
    return "moved";
  }
  const standing = await tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, [...destinations]))
    .limit(destinations.length);
  if (standing.length < destinations.length || destinations.includes(rowId)) {
    return "no-destination";
  }
  const overfull = await tx
    .select({ id: sql<string>`overfull.id` })
    .from(
      sql`(
        WITH RECURSIVE taken (destination, id) AS (
          SELECT destination.id, start.id
            FROM ${caseLawDecisions} destination
            CROSS JOIN LATERAL (VALUES (destination.id), (${rowId}::uuid)) AS start (id)
           WHERE destination.id IN (${sql.join(
             destinations.map((id) => sql`${id}::uuid`),
             sql`, `,
           )})
          UNION
          SELECT taken.destination, along.id
            FROM taken
            CROSS JOIN LATERAL (
              SELECT ${caseLawDecisions.id} AS id
                FROM ${caseLawDecisions}
               WHERE ${decisionAbsorbedIntoSql(caseLawDecisions.metadata)} = taken.id::text
              UNION ALL
              ${rowsReservedInSql(sql`taken.id`)}
            ) along
        )
        SELECT taken.destination AS id
          FROM taken
         WHERE taken.id <> taken.destination
         GROUP BY taken.destination
        HAVING count(*) > ${DECISION_ABSORBED_ROWS_MAX}
      ) AS overfull`,
    )
    .limit(1);
  return overfull.length === 0 ? null : "full";
};

/**
 * Lock the row an absorption takes, the judgment it is placed in, the
 * decision it goes into, every row that names the first or the last, and the
 * decisions the row's citations lead to or come from
 * (`lockCaseLawDecisionRowsForRemoval`), and answer the decision it goes
 * into; null when that decision is gone. The
 * graph is held exclusive and every record is written under it, so the rows
 * read before the lock are the rows that name them after it.
 */
export const lockAbsorptionRowsTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  {
    rowId,
    judgmentId,
  }: {
    rowId: SafeId<"caseLawDecision">;
    judgmentId: SafeId<"caseLawDecision">;
  },
): Promise<AbsorptionTarget | null> => {
  const target = await absorptionTargetOf(tx, judgmentId);
  const namingRows = await rowsNamingEither(tx, [rowId, target.decisionId]);
  // The row leaves publication: its neighbours are locked with it.
  await lockCaseLawDecisionRowsForRemoval({
    tx,
    decisionIds: [rowId],
    alongside: [
      judgmentId,
      target.decisionId,
      ...namingRows.map(({ id }) => id),
    ],
  });
  // A removal takes no part in the graph's admission, so the decision may
  // have gone while the lock waited for it.
  const held = await tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, target.decisionId))
    .limit(1);
  return held.length === 0 ? null : target;
};
