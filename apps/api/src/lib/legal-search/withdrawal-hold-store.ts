/**
 * The one store of withdrawal holds (`case_law_withdrawal_holds`): who holds a
 * withdrawn decision's text back, at which instant, and how far its work has
 * come. Every write, read and count of the table goes through here.
 *
 * A hold is written by its owner in the transaction that marks the decision
 * (`withdraw-document.ts`), so no mark exists that no hold names. It goes away
 * only with the end that owner builds (`decision-row.ts` releases every hold
 * at the cleared instant in the clear's own transaction), or when the owner's
 * work finds the decision no longer withdrawn at the instant it held.
 */
import { and, eq, gt, inArray, isNotNull, lte, ne, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import { DAY_IN_MS } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawSources,
  caseLawWithdrawalHolds,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { decisionAbsorbedIntoSql } from "@/api/lib/case-law/decision-absorption";
import {
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { transitionLifecycle } from "@/api/lib/db/transitions";
import type { TransitionTransaction } from "@/api/lib/db/transitions";
import {
  WITHDRAWAL_HOLD_OWNER,
  WITHDRAWAL_HOLD_STATE,
} from "@/api/lib/legal-search/withdrawal-hold-state";
import type {
  CannotRebuildReason,
  WithdrawalHoldOwner,
  WithdrawalHoldState,
} from "@/api/lib/legal-search/withdrawal-hold-state";
import { WITHDRAWAL_HOLD_TRANSITIONS } from "@/api/lib/legal-search/withdrawal-hold-transitions";
import type { FailureTag } from "@/api/lib/observability/failure-tags.gen";

/** When a pending hold's owner tries again, by attempts made so far. */
const HOLD_RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  60 * 60_000,
  DAY_IN_MS,
  7 * DAY_IN_MS,
] as const;

const holdRetryDelayMs = (attempts: number): number =>
  HOLD_RETRY_DELAYS_MS.at(
    Math.max(0, Math.min(attempts, HOLD_RETRY_DELAYS_MS.length - 1)),
  ) ?? 7 * DAY_IN_MS;

/** One owner's hold on one decision. */
export type WithdrawalHoldKey = {
  decisionId: SafeId<"caseLawDecision">;
  ownerKind: WithdrawalHoldOwner;
  ownerDecisionId: SafeId<"caseLawDecision">;
};

export type WithdrawalHold = WithdrawalHoldKey & {
  sourceId: SafeId<"caseLawSource">;
  since: TimestampCasToken;
  state: WithdrawalHoldState;
  cannotRebuildReason: CannotRebuildReason | null;
  attempts: number;
};

const holdColumns = {
  decisionId: caseLawWithdrawalHolds.decisionId,
  ownerKind: caseLawWithdrawalHolds.ownerKind,
  ownerDecisionId: caseLawWithdrawalHolds.ownerDecisionId,
  sourceId: caseLawWithdrawalHolds.sourceId,
  since: timestampCasToken(caseLawWithdrawalHolds.since),
  state: caseLawWithdrawalHolds.state,
  cannotRebuildReason: caseLawWithdrawalHolds.cannotRebuildReason,
  attempts: caseLawWithdrawalHolds.attempts,
};

/**
 * The hold names the instant the row is withdrawn at: both columns are
 * timestamptz, compared in Postgres at full precision.
 */
const holdAtRowInstant = (decisions: typeof caseLawDecisions): SQL =>
  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- column-to-column comparison evaluated in Postgres; no JS Date is bound
  eq(caseLawWithdrawalHolds.since, decisions.textWithdrawnAt);

const holdOf = ({
  decisionId,
  ownerKind,
  ownerDecisionId,
}: WithdrawalHoldKey) =>
  and(
    eq(caseLawWithdrawalHolds.decisionId, decisionId),
    eq(caseLawWithdrawalHolds.ownerKind, ownerKind),
    eq(caseLawWithdrawalHolds.ownerDecisionId, ownerDecisionId),
  );

/**
 * Record, in the transaction that marked the decision, that this owner holds
 * it at `since`. A hold the owner already had at another instant held a
 * withdrawal the row no longer carries (the mark only joins the row's
 * current instant), so it is replaced by a new one in `state`, and so is one
 * that was refused: this mark was admitted. Any other hold already at `since`
 * is left as its owner's work left it.
 */
export const recordWithdrawalHoldTx = async (
  tx: Pick<Transaction, "delete" | "insert" | "select">,
  {
    key,
    since,
    state,
    now,
  }: {
    key: WithdrawalHoldKey;
    since: TimestampCasToken;
    state: Exclude<WithdrawalHoldState, "cannot-rebuild" | "refused">;
    now: Date;
  },
): Promise<void> => {
  const decision = (
    await tx
      .select({ sourceId: caseLawDecisions.sourceId })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, key.decisionId))
      .limit(1)
  ).at(0);
  if (decision === undefined) {
    return;
  }
  const nextAttemptAt = new Date(now.getTime() + holdRetryDelayMs(0));
  // audit: skip — durable owner record of a withdrawal; the withdrawal's audit row is written with its emptying
  await tx
    .delete(caseLawWithdrawalHolds)
    .where(
      and(
        holdOf(key),
        or(
          sql`${caseLawWithdrawalHolds.since} IS DISTINCT FROM ${since}::timestamptz`,
          eq(caseLawWithdrawalHolds.state, WITHDRAWAL_HOLD_STATE.REFUSED),
        ),
      ),
    );
  // audit: skip — durable owner record of a withdrawal; the withdrawal's audit row is written with its emptying
  await tx
    .insert(caseLawWithdrawalHolds)
    .values({
      id: createSafeId<"caseLawWithdrawalHold">(),
      decisionId: key.decisionId,
      sourceId: decision.sourceId,
      since: sql`${since}::timestamptz`,
      ownerKind: key.ownerKind,
      ownerDecisionId: key.ownerDecisionId,
      state,
      nextAttemptAt,
    })
    // A mark that joined the instant the hold already names leaves the hold
    // as its owner's work left it.
    .onConflictDoNothing({
      target: [
        caseLawWithdrawalHolds.decisionId,
        caseLawWithdrawalHolds.ownerKind,
        caseLawWithdrawalHolds.ownerDecisionId,
      ],
    });
};

/**
 * Release every hold at the instant an owner's end cleared, in the clear's
 * own transaction: the rebuild that ends a withdrawal composes the decision
 * without every erased supplement, so it is the end of every hold that joined
 * that withdrawal.
 */
export const releaseWithdrawalHoldsAtTx = async (
  tx: Pick<Transaction, "delete">,
  {
    decisionId,
    since,
  }: { decisionId: SafeId<"caseLawDecision">; since: TimestampCasToken },
): Promise<void> => {
  // audit: skip — the owner's end that cleared the withdrawal is the record
  await tx
    .delete(caseLawWithdrawalHolds)
    .where(
      and(
        eq(caseLawWithdrawalHolds.decisionId, decisionId),
        timestampMatchesCasToken(caseLawWithdrawalHolds.since, since),
      ),
    );
};

/** The owner of a hold, as an end names it. */
export type WithdrawalHoldOwnerRef = Pick<
  WithdrawalHoldKey,
  "ownerKind" | "ownerDecisionId"
>;

/**
 * As SQL over the row being written: this owner holds the row at the instant
 * it is withdrawn at.
 */
const withdrawalHeldBySql = (
  decisions: typeof caseLawDecisions,
  owner: WithdrawalHoldOwnerRef,
): SQL => sql`EXISTS (
  SELECT 1
  FROM ${caseLawWithdrawalHolds}
  WHERE ${caseLawWithdrawalHolds.decisionId} = ${decisions.id}
    AND ${holdAtRowInstant(decisions)}
    AND ${caseLawWithdrawalHolds.ownerKind} = ${owner.ownerKind}
    AND ${caseLawWithdrawalHolds.ownerDecisionId} = ${owner.ownerDecisionId}
)`;

/**
 * Release one owner's hold, only while the decision is not withdrawn at the
 * instant the hold names: the owner found its work done by another's end.
 * Returns whether it was released.
 */
export const releaseEndedWithdrawalHoldTx = async (
  tx: Pick<Transaction, "delete">,
  key: WithdrawalHoldKey,
): Promise<boolean> => {
  // audit: skip — releases an owner record whose withdrawal another owner's end already cleared
  const released = await tx
    .delete(caseLawWithdrawalHolds)
    .where(
      and(
        holdOf(key),
        sql`NOT EXISTS (SELECT 1 FROM ${caseLawDecisions} WHERE ${caseLawDecisions.id} = ${caseLawWithdrawalHolds.decisionId} AND ${holdAtRowInstant(caseLawDecisions)})`,
      ),
    )
    .returning({ id: caseLawWithdrawalHolds.id });
  return released.length > 0;
};

type HoldTransitionTransaction = TransitionTransaction &
  Pick<Transaction, "select">;

const skipHoldTransitionAudit = async () => await Promise.resolve();

/** The id of this owner's hold, if it has one. */
const holdIdOf = async (
  tx: Pick<Transaction, "select">,
  key: WithdrawalHoldKey,
): Promise<SafeId<"caseLawWithdrawalHold"> | undefined> =>
  (
    await tx
      .select({ id: caseLawWithdrawalHolds.id })
      .from(caseLawWithdrawalHolds)
      .where(holdOf(key))
      .limit(1)
  ).at(0)?.id;

/**
 * A pending hold whose judgment cannot be rebuilt: counted, never retried. A
 * hold that is not pending (gone, or settled) stays as it is.
 */
export const markWithdrawalHoldCannotRebuildTx = async (
  tx: HoldTransitionTransaction,
  key: WithdrawalHoldKey,
  reason: CannotRebuildReason,
): Promise<void> => {
  const id = await holdIdOf(tx, key);
  if (id === undefined) {
    return;
  }
  await transitionLifecycle({
    tx,
    spec: WITHDRAWAL_HOLD_TRANSITIONS,
    id,
    moves: {
      state: {
        from: [WITHDRAWAL_HOLD_STATE.PENDING],
        to: WITHDRAWAL_HOLD_STATE.CANNOT_REBUILD,
      },
    },
    set: { cannotRebuildReason: reason, lastError: null },
    // The hold is the durable owner record of a withdrawal; the redaction
    // owner audits the erasure.
    recordTransitionAuditEvent: skipHoldTransitionAudit,
  });
};

/**
 * The absorption is complete; the hold stays as the record its revert reads.
 * A hold already absorbed at this instant (a run that joined it) stays so.
 */
export const markAbsorptionHoldAbsorbedTx = async (
  tx: HoldTransitionTransaction,
  key: WithdrawalHoldKey & {
    ownerKind: typeof WITHDRAWAL_HOLD_OWNER.ABSORPTION;
  },
): Promise<void> => {
  const id = await holdIdOf(tx, key);
  if (id === undefined) {
    return;
  }
  await transitionLifecycle({
    tx,
    spec: WITHDRAWAL_HOLD_TRANSITIONS,
    id,
    moves: {
      state: {
        from: [WITHDRAWAL_HOLD_STATE.PENDING],
        to: WITHDRAWAL_HOLD_STATE.ABSORBED,
      },
    },
    set: { lastError: null },
    // The hold is the durable owner record of a withdrawal; the absorption's
    // emptying audits the document's removal.
    recordTransitionAuditEvent: skipHoldTransitionAudit,
  });
};

/**
 * A pending absorption that is refused: counted, and not retried, with the
 * tag of the error that refused it, or none (`WITHDRAWAL_HOLD_STATE.REFUSED`).
 * A hold that is not pending (gone, or settled) stays as it is.
 */
export const markAbsorptionHoldRefusedTx = async (
  tx: HoldTransitionTransaction,
  key: WithdrawalHoldKey,
  tag: FailureTag | null,
): Promise<void> => {
  const id = await holdIdOf(tx, key);
  if (id === undefined) {
    return;
  }
  await transitionLifecycle({
    tx,
    spec: WITHDRAWAL_HOLD_TRANSITIONS,
    id,
    moves: {
      state: {
        from: [WITHDRAWAL_HOLD_STATE.PENDING],
        to: WITHDRAWAL_HOLD_STATE.REFUSED,
      },
    },
    set: { lastError: tag },
    // The hold is the durable owner record of a withdrawal; the absorption's
    // emptying audits the document's removal.
    recordTransitionAuditEvent: skipHoldTransitionAudit,
  });
};

/**
 * Record, in the transaction that withdrew the row at `since`, that its
 * absorption into the judgment is refused.
 */
export const recordRefusedAbsorptionHoldTx = async (
  tx: HoldTransitionTransaction & Pick<Transaction, "delete" | "insert">,
  {
    decisionId,
    judgmentId,
    since,
    tag,
    now,
  }: {
    decisionId: SafeId<"caseLawDecision">;
    judgmentId: SafeId<"caseLawDecision">;
    since: TimestampCasToken;
    tag: FailureTag | null;
    now: Date;
  },
): Promise<void> => {
  const key = {
    decisionId,
    ownerKind: WITHDRAWAL_HOLD_OWNER.ABSORPTION,
    ownerDecisionId: judgmentId,
  };
  await recordWithdrawalHoldTx(tx, {
    key,
    since,
    state: WITHDRAWAL_HOLD_STATE.PENDING,
    now,
  });
  await markAbsorptionHoldRefusedTx(tx, key, tag);
};

/**
 * A pending absorption hold on a row withdrawn at the instant the hold names:
 * the row goes into the hold's judgment once its owner's work is done.
 */
const reservedAbsorptionSql = sql`
      FROM ${caseLawWithdrawalHolds}
      JOIN ${caseLawDecisions}
        ON ${caseLawDecisions.id} = ${caseLawWithdrawalHolds.decisionId}
       AND ${holdAtRowInstant(caseLawDecisions)}
     WHERE ${caseLawWithdrawalHolds.ownerKind} = ${WITHDRAWAL_HOLD_OWNER.ABSORPTION}
       AND ${caseLawWithdrawalHolds.state} = ${WITHDRAWAL_HOLD_STATE.PENDING}`;

/** As SQL: the rows whose pending absorption names this judgment, as `id`. */
export const rowsReservedInSql = (judgmentId: SQLWrapper): SQL => sql`
    SELECT ${caseLawWithdrawalHolds.decisionId} AS id ${reservedAbsorptionSql}
       AND ${caseLawWithdrawalHolds.ownerDecisionId} = ${judgmentId}`;

/** As SQL: the judgments this row's pending absorptions name, as `id`. */
export const judgmentsReservedForSql = (decisionId: SQLWrapper): SQL => sql`
    SELECT ${caseLawWithdrawalHolds.ownerDecisionId} AS id ${reservedAbsorptionSql}
       AND ${caseLawWithdrawalHolds.decisionId} = ${decisionId}`;

/**
 * As SQL: every decision a row placed in this one ends up in, as `id`: the
 * decision, and, for each one that is absorbed or whose absorption is
 * pending, the decision that one goes into.
 */
export const absorptionDestinationsSql = (decisionId: SQLWrapper): SQL => sql`
    WITH RECURSIVE reached (id) AS (
      SELECT ${decisionId}::uuid
      UNION
      SELECT onward.id
        FROM reached
        CROSS JOIN LATERAL (
          SELECT ${decisionAbsorbedIntoSql(sql`along.metadata`)}::uuid AS id
            FROM ${caseLawDecisions} along
           WHERE along.id = reached.id
             AND ${decisionAbsorbedIntoSql(sql`along.metadata`)} IS NOT NULL
          UNION ALL
          ${judgmentsReservedForSql(sql`reached.id`)}
        ) onward
    )
    SELECT reached.id FROM reached`;

/**
 * As SQL: the decision is taken down, itself or with a decision it ends up
 * in. An absorbed decision carries no mark of its own when the one it went
 * into is redacted, so its own column never answers this.
 */
const decisionTakenDownSql = (
  decisionId: SQLWrapper,
): SQL<boolean> => sql<boolean>`EXISTS (
    SELECT 1
      FROM (${absorptionDestinationsSql(decisionId)}) destination
      JOIN ${caseLawDecisions} reached_decision
        ON reached_decision.id = destination.id
     WHERE reached_decision.redacted_at IS NOT NULL
  )`;

/** As SQL: the judgments whose absorptions hold this withdrawn row, as `id`. */
const absorptionOwnersSql = (decisions: typeof caseLawDecisions): SQL => sql`
    SELECT held.owner_decision_id AS id
      FROM ${caseLawWithdrawalHolds} held
     WHERE held.decision_id = ${decisions.id}
       AND held.since = ${decisions.textWithdrawnAt}
       AND held.owner_kind = ${WITHDRAWAL_HOLD_OWNER.ABSORPTION}`;

/**
 * As SQL over a row: it is a supplement of a decision taken down, and is
 * withheld with it. No write of the row and no placement of the supplement
 * ends that; only a release made for it could. A row a second judgment holds
 * too, which is not taken down, had moved there before the takedown, and is
 * that judgment's.
 */
const withheldByTakedownSql = (
  decisions: typeof caseLawDecisions,
): SQL => sql`(${decisions.textWithdrawnAt} IS NOT NULL
    AND EXISTS (SELECT 1 FROM (${absorptionOwnersSql(decisions)}) judgment)
    AND NOT EXISTS (
      SELECT 1
        FROM (${absorptionOwnersSql(decisions)}) judgment
       WHERE NOT ${decisionTakenDownSql(sql`judgment.id`)}
    ))`;

/**
 * As SQL over the row being written: this owner's end may clear its
 * withdrawal. The owner holds the row at the instant it is withdrawn at, and
 * no takedown withholds it. Asked in the write's own statement, under the row
 * lock and the citation graph every redaction holds, so an end read before a
 * redaction of the judgment, or of a decision it went into, clears nothing.
 */
export const withdrawalEndableBySql = (
  decisions: typeof caseLawDecisions,
  owner: WithdrawalHoldOwnerRef,
): SQL =>
  sql`(${withdrawalHeldBySql(decisions, owner)} AND NOT ${withheldByTakedownSql(decisions)})`;

/** A supplement's own row: by its id, or by the publisher's id for it. */
type SupplementRowRef =
  | { type: "row"; decisionId: SafeId<"caseLawDecision"> }
  | {
      type: "publisher";
      sourceId: SafeId<"caseLawSource">;
      sourceDocumentId: string;
    };

/**
 * The judgment a supplement's own row is withheld with, undefined when the
 * row is not withheld or there is none.
 */
export const readWithholdingJudgmentTx = async (
  tx: Pick<Transaction, "select">,
  row: SupplementRowRef,
): Promise<SafeId<"caseLawDecision"> | undefined> =>
  (
    await tx
      .select({ judgmentId: caseLawWithdrawalHolds.ownerDecisionId })
      .from(caseLawWithdrawalHolds)
      .innerJoin(
        caseLawDecisions,
        and(
          eq(caseLawDecisions.id, caseLawWithdrawalHolds.decisionId),
          holdAtRowInstant(caseLawDecisions),
        ),
      )
      .where(
        and(
          row.type === "row"
            ? eq(caseLawDecisions.id, row.decisionId)
            : and(
                eq(caseLawDecisions.sourceId, row.sourceId),
                eq(caseLawDecisions.sourceDocumentId, row.sourceDocumentId),
              ),
          eq(
            caseLawWithdrawalHolds.ownerKind,
            WITHDRAWAL_HOLD_OWNER.ABSORPTION,
          ),
          withheldByTakedownSql(caseLawDecisions),
        ),
      )
      .orderBy(caseLawWithdrawalHolds.ownerDecisionId)
      .limit(1)
  ).at(0)?.judgmentId;

/** Which of these decisions are taken down, themselves or with another. */
export const readTakenDownDecisionsTx = async (
  tx: Pick<Transaction, "select">,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<ReadonlySet<SafeId<"caseLawDecision">>> => {
  if (decisionIds.length === 0) {
    return new Set();
  }
  const rows = await tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(
      and(
        inArray(caseLawDecisions.id, [...decisionIds]),
        decisionTakenDownSql(caseLawDecisions.id),
      ),
    )
    .limit(decisionIds.length);
  return new Set(rows.map(({ id }) => id));
};

/**
 * The row is absorbed into `key`'s judgment: absorption holds that name
 * another judgment, which the supplement left, hold it no longer.
 */
export const releaseOtherAbsorptionHoldsTx = async (
  tx: Pick<Transaction, "delete">,
  key: WithdrawalHoldKey,
): Promise<void> => {
  // audit: skip — durable owner record of a withdrawal; the absorption that replaced it is the record
  await tx
    .delete(caseLawWithdrawalHolds)
    .where(
      and(
        eq(caseLawWithdrawalHolds.decisionId, key.decisionId),
        eq(caseLawWithdrawalHolds.ownerKind, WITHDRAWAL_HOLD_OWNER.ABSORPTION),
        ne(caseLawWithdrawalHolds.ownerDecisionId, key.ownerDecisionId),
      ),
    );
};

/** A pending hold whose owner could not finish now: try again later. */
export const deferWithdrawalHoldTx = async (
  tx: Pick<Transaction, "update">,
  key: WithdrawalHoldKey,
  { now, error }: { now: Date; error: string },
): Promise<void> => {
  // audit: skip — durable owner record of a withdrawal; retry schedule only
  await tx
    .update(caseLawWithdrawalHolds)
    .set({
      attempts: sql`${caseLawWithdrawalHolds.attempts} + 1`,
      // The delay after this attempt, the last one repeating: attempt k
      // (counted from 1) waits `HOLD_RETRY_DELAYS_MS[k]`, which is the
      // 1-based SQL element k + 1 of the same list.
      nextAttemptAt: sql`${now.toISOString()}::timestamptz + (${sql.raw(
        `ARRAY[${HOLD_RETRY_DELAYS_MS.join(", ")}]::bigint[]`,
      )})[least(${caseLawWithdrawalHolds.attempts} + 2, ${HOLD_RETRY_DELAYS_MS.length})] * interval '1 millisecond'`,
      lastError: error,
    })
    .where(
      and(
        holdOf(key),
        eq(caseLawWithdrawalHolds.state, WITHDRAWAL_HOLD_STATE.PENDING),
      ),
    );
};

/** Every hold one owner has, whatever its state. */
export const readOwnerWithdrawalHolds = async (
  scopedDb: ScopedDb,
  owner: Pick<WithdrawalHoldKey, "ownerKind" | "ownerDecisionId">,
): Promise<WithdrawalHold[]> =>
  await scopedDb(
    async (tx) =>
      await tx
        .select(holdColumns)
        .from(caseLawWithdrawalHolds)
        .where(
          and(
            eq(caseLawWithdrawalHolds.ownerKind, owner.ownerKind),
            eq(caseLawWithdrawalHolds.ownerDecisionId, owner.ownerDecisionId),
          ),
        )
        // SAFETY: an erasure holds only the judgments that composed the
        // decisions it erased, the rulings of one docket; a limit would let
        // its completion check miss a pending hold.
        // oxlint-disable-next-line require-query-limit/require-query-limit -- bounded by one erasure's holders, and every row is needed; see SAFETY above
        .orderBy(caseLawWithdrawalHolds.decisionId),
  );

/**
 * The absorption hold on a row at the instant the row is withdrawn at, read
 * in the caller's transaction; undefined when no absorption holds it there.
 */
export const readAbsorptionHoldTx = async (
  tx: Pick<Transaction, "select">,
  decisionId: SafeId<"caseLawDecision">,
): Promise<WithdrawalHold | undefined> =>
  (
    await tx
      .select(holdColumns)
      .from(caseLawWithdrawalHolds)
      .innerJoin(
        caseLawDecisions,
        and(
          eq(caseLawDecisions.id, caseLawWithdrawalHolds.decisionId),
          holdAtRowInstant(caseLawDecisions),
        ),
      )
      .where(
        and(
          eq(caseLawWithdrawalHolds.decisionId, decisionId),
          eq(
            caseLawWithdrawalHolds.ownerKind,
            WITHDRAWAL_HOLD_OWNER.ABSORPTION,
          ),
        ),
      )
      .limit(1)
  ).at(0);

/** Pending absorption holds whose retry is due, after `after` by id. */
export const selectDueAbsorptionHolds = async ({
  scopedDb,
  now,
  after,
  limit,
}: {
  scopedDb: ScopedDb;
  now: Date;
  after: SafeId<"caseLawWithdrawalHold"> | null;
  limit: number;
}): Promise<(WithdrawalHold & { id: SafeId<"caseLawWithdrawalHold"> })[]> =>
  await scopedDb(
    async (tx) =>
      await tx
        .select({ id: caseLawWithdrawalHolds.id, ...holdColumns })
        .from(caseLawWithdrawalHolds)
        .where(
          and(
            eq(
              caseLawWithdrawalHolds.ownerKind,
              WITHDRAWAL_HOLD_OWNER.ABSORPTION,
            ),
            eq(caseLawWithdrawalHolds.state, WITHDRAWAL_HOLD_STATE.PENDING),
            // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- due cutoff read from the scheduler's clock; a truncated boundary only moves a retry by under a millisecond
            lte(caseLawWithdrawalHolds.nextAttemptAt, now),
            after === null ? undefined : gt(caseLawWithdrawalHolds.id, after),
          ),
        )
        .orderBy(caseLawWithdrawalHolds.id)
        .limit(limit),
  );

/**
 * The census of withdrawals, per source: withdrawn decisions, those no hold
 * names at their instant (`unowned`), holds whose decision is not withdrawn
 * at the instant they name (`stale`), both expected to be zero, and the
 * holds still waiting on their owner (`pending`, with the earliest absorption
 * retry), left because the judgment cannot be rebuilt (`cannotRebuild`), or
 * refused by a decision that takes no more rows (`refused`).
 */
export const withdrawalHoldCensusQuery = (
  db: Transaction,
  sourceIds: SafeId<"caseLawSource">[],
) => {
  const heldAtInstant = sql`EXISTS (SELECT 1 FROM ${caseLawWithdrawalHolds} WHERE ${caseLawWithdrawalHolds.decisionId} = ${caseLawDecisions.id} AND ${holdAtRowInstant(caseLawDecisions)})`;
  const withdrawn = db
    .select({
      withdrawnDecisions: sql<number>`count(*)::int`.as("withdrawn_decisions"),
      unownedWithdrawals:
        sql<number>`count(*) filter (where NOT ${heldAtInstant})::int`.as(
          "unowned_withdrawals",
        ),
    })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, caseLawSources.id),
        isNotNull(caseLawDecisions.textWithdrawnAt),
      ),
    )
    .as("withdrawn_census");
  const holds = db
    .select({
      staleHolds:
        sql<number>`count(*) filter (where NOT EXISTS (SELECT 1 FROM ${caseLawDecisions} WHERE ${caseLawDecisions.id} = ${caseLawWithdrawalHolds.decisionId} AND ${holdAtRowInstant(caseLawDecisions)}))::int`.as(
          "stale_holds",
        ),
      pendingHolds:
        sql<number>`count(*) filter (where ${caseLawWithdrawalHolds.state} = ${WITHDRAWAL_HOLD_STATE.PENDING})::int`.as(
          "pending_holds",
        ),
      cannotRebuildHolds:
        sql<number>`count(*) filter (where ${caseLawWithdrawalHolds.state} = ${WITHDRAWAL_HOLD_STATE.CANNOT_REBUILD})::int`.as(
          "cannot_rebuild_holds",
        ),
      refusedHolds:
        sql<number>`count(*) filter (where ${caseLawWithdrawalHolds.state} = ${WITHDRAWAL_HOLD_STATE.REFUSED})::int`.as(
          "refused_holds",
        ),
      // An erasure's holds are retried by its own item; an absorption's by
      // its hold.
      nextAbsorptionRetryAt:
        sql<Date | null>`min(${caseLawWithdrawalHolds.nextAttemptAt}) filter (where ${caseLawWithdrawalHolds.state} = ${WITHDRAWAL_HOLD_STATE.PENDING} AND ${caseLawWithdrawalHolds.ownerKind} = ${WITHDRAWAL_HOLD_OWNER.ABSORPTION})`
          .mapWith(caseLawWithdrawalHolds.nextAttemptAt)
          .as("next_absorption_retry_at"),
    })
    .from(caseLawWithdrawalHolds)
    .where(eq(caseLawWithdrawalHolds.sourceId, caseLawSources.id))
    .as("hold_census");
  return db
    .select({
      sourceId: caseLawSources.id,
      withdrawnDecisions: withdrawn.withdrawnDecisions,
      unownedWithdrawals: withdrawn.unownedWithdrawals,
      staleHolds: holds.staleHolds,
      pendingHolds: holds.pendingHolds,
      cannotRebuildHolds: holds.cannotRebuildHolds,
      refusedHolds: holds.refusedHolds,
      nextAbsorptionRetryAt: holds.nextAbsorptionRetryAt,
    })
    .from(caseLawSources)
    .innerJoinLateral(withdrawn, sql`true`)
    .innerJoinLateral(holds, sql`true`)
    .where(inArray(caseLawSources.id, sourceIds));
};

/** Whether any hold of this owner still waits on its work. */
export const ownerHasOpenHolds = (holds: readonly WithdrawalHold[]): boolean =>
  holds.some(({ state }) => state === WITHDRAWAL_HOLD_STATE.PENDING);
