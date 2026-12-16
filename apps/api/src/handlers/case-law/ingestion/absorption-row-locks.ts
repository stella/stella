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
import { eq, or } from "drizzle-orm";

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
 * Whether the decision a row goes into takes it and the rows that name it.
 * Asked before anything of the row is withdrawn, so a row it does not take
 * stays as it is. The database decides at the write
 * (`ABSORBED_ROWS_MAX_CONSTRAINT`).
 */
export const absorptionFits = async (
  tx: Pick<Transaction, "select">,
  {
    rowId,
    targetId,
  }: { rowId: SafeId<"caseLawDecision">; targetId: SafeId<"caseLawDecision"> },
): Promise<boolean> => {
  // The row itself may name the decision already, so one more than fits.
  const named = await readBounded(
    rowsNamingEither(tx, [rowId, targetId]),
    DECISION_ABSORBED_ROWS_MAX,
  );
  return (
    named.type !== "overflow" &&
    named.rows.filter(({ id }) => id !== rowId).length <
      DECISION_ABSORBED_ROWS_MAX
  );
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
