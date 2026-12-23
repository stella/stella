import { panic, Result, TaggedError } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { DAY_IN_MS } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawDroppedCopies,
  caseLawHeldDecisionAttachments,
  caseLawSavedStates,
} from "@/api/db/schema";
import { eraseDecisionFromSave } from "@/api/handlers/case-law/ingestion/bulk-load/erase-save";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { isCorpusObjectInUseTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  deleteHeldCorpusObject,
  isHoldableCorpusAddress,
} from "@/api/lib/legal-search/corpus-address-holds";
import {
  caseLawRawPayloadOwnerId,
  deleteRawKeys,
  isLegacyCaseLawRawKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

const MINUTE_MS = 60 * 1000;

const CLAIM_LIMIT = 50;
/** The job runs every minute, and a load replaces fewer decisions in one. */
const DROP_LIMIT = 5000;
const REMOVAL_TIMEOUT_MS = 2 * MINUTE_MS;

/**
 * How long after a save was recorded it is normally there, if it ever comes.
 * The loader sends nothing later than `PRIOR_SAVE_SEND_WITHIN_MS` after it
 * began to write the record; the rest of the hour is for a request already on
 * its way. A save that is not there is looked for again after this hour.
 */
export const SAVED_STATE_SETTLE_MS = 60 * MINUTE_MS;

/**
 * How long a save that is not there is looked for, once a day, before its
 * record goes. Bound to the bucket's lifecycle rule, which removes every save
 * 30 days after it was stored; five days more, because the store may remove it
 * a day or more late. So a save that is stored late is found whatever let it
 * through, and the promise of an erasure does not rest on how long a signature
 * lasts.
 */
export const SAVED_STATE_SOUGHT_MS = 35 * DAY_IN_MS;

/**
 * A failed attempt at a removal owed for longer than this is an error in the
 * log. Attempts are up to a quarter day apart, and so are the reports.
 */
const OVERDUE_MS = DAY_IN_MS;

class ErasedCopyAddressUnknownError extends TaggedError(
  "ErasedCopyAddressUnknownError",
)<{ message: string }> {}

class ErasedCopyStillNamedError extends TaggedError(
  "ErasedCopyStillNamedError",
)<{ message: string }> {}

type RemovalColumns = Record<
  "attemptCount" | "nextAttemptAt" | "owedSince",
  PgColumn
>;

const milliseconds = (value: number): SQL =>
  sql`${value}::double precision * interval '1 millisecond'`;

/** The next attempt, further out each time and at most a quarter day. */
const nextAttempt = ({ attemptCount }: Pick<RemovalColumns, "attemptCount">) =>
  sql`now() + LEAST(
    ${milliseconds(DAY_IN_MS / 4)},
    ${milliseconds(MINUTE_MS)} * POWER(2, LEAST(${attemptCount}, 12))
  )`;

const isOverdue = ({ owedSince }: Pick<RemovalColumns, "owedSince">) =>
  sql<boolean>`${owedSince} < now() - ${milliseconds(OVERDUE_MS)}`;

const isDue = ({ nextAttemptAt }: Pick<RemovalColumns, "nextAttemptAt">): SQL =>
  sql`${nextAttemptAt} <= now()`;

const claimDroppedCopies = async (scopedDb: ScopedDb) => {
  const push = replayWrite(caseLawDroppedCopies, {
    attemptCount: sql`${caseLawDroppedCopies.attemptCount} + 1`,
    nextAttemptAt: nextAttempt(caseLawDroppedCopies),
  });
  return await scopedDb(
    async (tx) =>
      // audit: skip — erasure bookkeeping; the removal it belongs to is audited in case_law_index_jobs
      await tx
        .update(caseLawDroppedCopies)
        .set(push.set)
        .where(
          and(
            push.setWhere,
            sql`${caseLawDroppedCopies.id} IN (
              SELECT due.id FROM ${caseLawDroppedCopies} AS due
              WHERE due.next_attempt_at <= now()
              ORDER BY due.next_attempt_at, due.id
              LIMIT ${CLAIM_LIMIT}
            )`,
            // Asked again under the row's lock, so two runs never share one.
            isDue(caseLawDroppedCopies),
          ),
        )
        .returning({
          id: caseLawDroppedCopies.id,
          sourceId: caseLawDroppedCopies.sourceId,
          sourceDocumentId: caseLawDroppedCopies.sourceDocumentId,
          hostSourceId: caseLawDroppedCopies.hostSourceId,
          address: caseLawDroppedCopies.address,
          overdue: isOverdue(caseLawDroppedCopies),
        }),
  );
};

type ClaimedCopy = Awaited<ReturnType<typeof claimDroppedCopies>>[number];

/** The tables whose rows join a publisher document to a decision. */
const DOCUMENT_ROWS = [
  {
    table: caseLawDecisionSourceIdentities,
    decisionId: caseLawDecisionSourceIdentities.decisionId,
    addresses: [caseLawDecisionSourceIdentities.sourceRawS3Key],
  },
  {
    table: caseLawDecisionSupplements,
    decisionId: caseLawDecisionSupplements.decisionId,
    addresses: [caseLawDecisionSupplements.sourceRawS3Key],
  },
  {
    table: caseLawHeldDecisionAttachments,
    decisionId: caseLawHeldDecisionAttachments.hostDecisionId,
    addresses: [
      caseLawHeldDecisionAttachments.sourceRawS3Key,
      caseLawHeldDecisionAttachments.documentBodyS3Key,
    ],
  },
] as const;

type PayloadUnderOwner = Pick<
  ClaimedCopy,
  "address" | "sourceDocumentId" | "sourceId"
> & { ownerId: SafeId<"caseLawDecision"> };

/**
 * Whether anything that is not erased still names a payload that lies under
 * `ownerId`'s prefix.
 *
 * A payload is written under the decision that holds it, so whoever names this
 * one holds it under that decision or the one it was retired into (an alias is
 * one hop, `canonicalDecisionIdSql`), or is a document that has left it: a
 * supplement gets its new judgment before its file follows. A document that
 * leaves is on record under the decision it left, so it is asked wherever it
 * is now.
 */
const isStillNamed = async (
  scopedDb: ScopedDb,
  { ownerId, sourceId, sourceDocumentId, address }: PayloadUnderOwner,
): Promise<boolean> => {
  const isOwner = (decisionId: PgColumn) =>
    sql`${decisionId} IN (${ownerId}::uuid, ${canonicalDecisionIdSql(ownerId)})`;
  const names = (addresses: readonly PgColumn[]) =>
    sql`(${sql.join(
      addresses.map((column) => sql`${column} = ${address}`),
      sql` OR `,
    )})`;
  const hasLeftOwner = (table: (typeof DOCUMENT_ROWS)[number]["table"]) => sql`
    (${table.sourceId}, ${table.sourceDocumentId}) IN (
      SELECT ${sourceId}::uuid, ${sourceDocumentId}::text
      UNION
      SELECT dropped.source_id, dropped.source_document_id::text
      FROM ${caseLawDroppedCopies} AS dropped
      WHERE dropped.decision_id = ${ownerId}::uuid AND dropped.address = ${address}
    )`;
  // One branch per index: an OR over both keys would read the whole table.
  const documentRows = DOCUMENT_ROWS.flatMap(
    ({ table, decisionId, addresses }) =>
      [isOwner(decisionId), hasLeftOwner(table)].map(
        (isCandidate) => sql`
          SELECT 1 FROM ${table}
          WHERE ${isCandidate} AND ${names(addresses)} AND NOT EXISTS (
            SELECT 1 FROM ${caseLawDecisions} AS erased
            WHERE erased.id = ${decisionId} AND erased.redacted_at IS NOT NULL
          )`,
      ),
  );
  const named = await scopedDb(
    async (tx) =>
      await tx
        .select({ found: sql<number>`1` })
        .from(
          sql`(${sql.join(
            [
              sql`
                SELECT 1 FROM ${caseLawDecisions}
                WHERE ${isOwner(caseLawDecisions.id)}
                  AND ${caseLawDecisions.redactedAt} IS NULL
                  AND ${names([
                    caseLawDecisions.sourceRawS3Key,
                    caseLawDecisions.parsedSourceRawS3Key,
                  ])}`,
              ...documentRows,
            ],
            sql` UNION ALL `,
          )}) AS named`,
        )
        .limit(1),
  );
  return named.length > 0;
};

/**
 * An original lies under the decision that held it when it was stored: the
 * erased one, an id retired into it, or one its document has since left. Any
 * of them may have lost it, so what is asked is whether one still has it.
 */
const removeDroppedCopy = async (
  scopedDb: ScopedDb,
  { sourceId, sourceDocumentId, hostSourceId, address }: ClaimedCopy,
  signal: AbortSignal,
): Promise<void> => {
  if (isHoldableCorpusAddress(address)) {
    await deleteHeldCorpusObject({ isInUse: isCorpusObjectInUseTx, scopedDb })(
      address,
      signal,
    );
    return;
  }
  const ownerId = caseLawRawPayloadOwnerId(address);
  if (ownerId !== null) {
    if (
      await isStillNamed(scopedDb, {
        ownerId,
        sourceId,
        sourceDocumentId,
        address,
      })
    ) {
      await Promise.reject(
        new ErasedCopyStillNamedError({
          message:
            "A former copy is still named by a decision that is not erased",
        }),
      );
    }
    await deleteRawKeys([address], signal);
    return;
  }
  // Shared by content across a source: the source-wide sweep deletes it once
  // it has proven that nothing live names it.
  if (
    isLegacyCaseLawRawKey(address, sourceId) ||
    (hostSourceId !== null && isLegacyCaseLawRawKey(address, hostSourceId))
  ) {
    return;
  }
  await Promise.reject(
    new ErasedCopyAddressUnknownError({
      message: "A former copy lies at an address no store is known for",
    }),
  );
};

const claimSavedStates = async (scopedDb: ScopedDb) => {
  const push = replayWrite(caseLawSavedStates, {
    attemptCount: sql`${caseLawSavedStates.attemptCount} + 1`,
    nextAttemptAt: nextAttempt(caseLawSavedStates),
  });
  return await scopedDb(
    async (tx) =>
      // audit: skip — erasure bookkeeping; the removal it belongs to is audited in case_law_index_jobs
      await tx
        .update(caseLawSavedStates)
        .set(push.set)
        .where(
          and(
            push.setWhere,
            sql`(${caseLawSavedStates.decisionId}, ${caseLawSavedStates.saveKey}) IN (
              SELECT due.decision_id, due.save_key FROM ${caseLawSavedStates} AS due
              WHERE due.next_attempt_at <= now()
              ORDER BY due.next_attempt_at, due.decision_id, due.save_key
              LIMIT ${CLAIM_LIMIT}
            )`,
            isDue(caseLawSavedStates),
          ),
        )
        .returning({
          decisionId: caseLawSavedStates.decisionId,
          saveKey: caseLawSavedStates.saveKey,
          sought: sql<boolean>`${caseLawSavedStates.savedAt} + ${milliseconds(SAVED_STATE_SOUGHT_MS)} <= now()`,
          overdue: isOverdue(caseLawSavedStates),
        }),
  );
};

export type RemoveErasedCaseLawCopiesResult = {
  removed: number;
  /** Saves that were not there, and are looked for again. */
  unsettled: number;
  failed: number;
  /** Of the failed ones, those owed for over a day. */
  overdue: number;
};

/**
 * Drop one batch of the records whose saves the store has removed by its own
 * rule. One an erasure has made due stays for {@link removeErasedCaseLawCopies},
 * which drops it after its last look.
 */
export const dropOutlivedSavedStates = async (
  scopedDb: ScopedDb,
): Promise<number> => {
  const dropped = await scopedDb(
    async (tx) =>
      // audit: skip — background case-law load bookkeeping; public case-law data
      await tx
        .delete(caseLawSavedStates)
        .where(
          and(
            sql`(${caseLawSavedStates.decisionId}, ${caseLawSavedStates.saveKey}) IN (
            SELECT outlived.decision_id, outlived.save_key
            FROM ${caseLawSavedStates} AS outlived
            WHERE outlived.next_attempt_at IS NULL
              AND outlived.saved_at <= now() - ${milliseconds(SAVED_STATE_SOUGHT_MS)}
            ORDER BY outlived.saved_at
            LIMIT ${DROP_LIMIT}
          )`,
            // Asked again under the row's lock: an erasure may just have come.
            isNull(caseLawSavedStates.nextAttemptAt),
          ),
        )
        .returning({ decisionId: caseLawSavedStates.decisionId }),
  );
  return dropped.length;
};

/**
 * Finish what an erasure could only record: remove the standalone objects its
 * decision once named, and take its former row out of the saves of a
 * replacing load. The erasure has denied everything packed by then.
 *
 * Only an erasure makes a record due, so one of a decision that is not erased
 * is never looked at. A record goes only when its removal is done. Until then
 * each run pushes the next attempt out before it touches the store, so a run
 * that dies is a failed attempt like any other.
 */
export const removeErasedCaseLawCopies = async ({
  scopedDb,
  signal,
}: {
  scopedDb: ScopedDb;
  signal: AbortSignal;
}): Promise<RemoveErasedCaseLawCopiesResult> => {
  const result = { removed: 0, unsettled: 0, failed: 0, overdue: 0 };
  /** Runs one removal; the record goes only once nothing is left to do. */
  const remove = async ({
    work,
    forget,
    overdue,
  }: {
    work: (removalSignal: AbortSignal) => Promise<"done" | "look-again">;
    forget: () => Promise<void>;
    overdue: boolean;
  }): Promise<void> => {
    signal.throwIfAborted();
    const done = await Result.tryPromise({
      try: async () => {
        const outcome = await work(
          AbortSignal.any([signal, AbortSignal.timeout(REMOVAL_TIMEOUT_MS)]),
        );
        if (outcome === "done") {
          await forget();
        }
        return outcome;
      },
      catch: (cause) => cause,
    });
    if (Result.isError(done)) {
      // Cut off by the scheduler, not failed: the claim comes due again.
      signal.throwIfAborted();
      result.failed += 1;
      result.overdue += overdue ? 1 : 0;
      captureError(
        done.error,
        handlerErrorContext("caselaw.removeErasedCopies.removal_error", {
          step: "removeErasedCaseLawCopies.remove",
        }),
      );
      return;
    }
    switch (done.value) {
      case "done":
        result.removed += 1;
        return;
      case "look-again":
        result.unsettled += 1;
        return;
      default:
        done.value satisfies never;
        panic("Unhandled outcome of a removal");
    }
  };

  for (const copy of await claimDroppedCopies(scopedDb)) {
    // One object at a time, each under a deadline of its own.
    await remove({
      overdue: copy.overdue,
      work: async (removalSignal) => {
        await removeDroppedCopy(scopedDb, copy, removalSignal);
        return "done";
      },
      forget: async () => {
        await scopedDb(
          async (tx) =>
            // audit: skip — erasure bookkeeping; the removal it belongs to is audited in case_law_index_jobs
            await tx
              .delete(caseLawDroppedCopies)
              .where(eq(caseLawDroppedCopies.id, copy.id)),
        );
      },
    });
  }
  for (const { decisionId, saveKey, sought, overdue } of await claimSavedStates(
    scopedDb,
  )) {
    // One save at a time, each under a deadline of its own.
    const record = and(
      eq(caseLawSavedStates.decisionId, decisionId),
      eq(caseLawSavedStates.saveKey, saveKey),
    );
    await remove({
      overdue,
      work: async (removalSignal) => {
        const save = await eraseDecisionFromSave({
          decisionId,
          saveKey,
          signal: removalSignal,
        });
        // Once it is there no upload writes over it (`createCorpusS3ObjectBefore`).
        if (save === "clear" || sought) {
          return "done";
        }
        // This look is over: what is owed from here on is the next one.
        const settlesAt = sql`${caseLawSavedStates.savedAt} + ${milliseconds(SAVED_STATE_SETTLE_MS)}`;
        const nextLook = sql`CASE WHEN ${settlesAt} > now() THEN ${settlesAt} ELSE now() + ${milliseconds(DAY_IN_MS)} END`;
        const wait = replayWrite(caseLawSavedStates, {
          owedSince: nextLook,
          nextAttemptAt: nextLook,
          attemptCount: 0,
        });
        await scopedDb(
          async (tx) =>
            // audit: skip — erasure bookkeeping; the removal it belongs to is audited in case_law_index_jobs
            await tx
              .update(caseLawSavedStates)
              .set(wait.set)
              .where(and(wait.setWhere, record)),
        );
        return "look-again";
      },
      forget: async () => {
        await scopedDb(
          async (tx) =>
            // audit: skip — erasure bookkeeping; the removal it belongs to is audited in case_law_index_jobs
            await tx.delete(caseLawSavedStates).where(record),
        );
      },
    });
  }
  return result;
};
