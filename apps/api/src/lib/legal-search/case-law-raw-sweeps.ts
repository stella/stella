import { panic, Result } from "better-result";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import { DAY_IN_MS, Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisionAliasMovedIdentities,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawRawSweeps,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { shareCaseLawDecisionRawPointers } from "@/api/lib/db/aggregate-lock";
import { liveCaseLawLegacyReferenceSql } from "@/api/lib/legal-search/case-law-legacy-reference-sql";
import { writeCaseLawRedactionTombstonesTx } from "@/api/lib/legal-search/corpus-tombstones";
import {
  eraseRawDocument,
  isLegacyCaseLawRawKey,
  legacyCaseLawRawPrefix,
  RAW_SOURCE_ERASURE_SETTLE_MS,
  RAW_SOURCE_FAMILY,
  rawDocumentPrefix,
} from "@/api/lib/legal-search/raw-source-storage";
import type { RawDocumentErasureIncompleteError } from "@/api/lib/legal-search/raw-source-storage";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { listS3ObjectPage } from "@/api/lib/s3";

/**
 * The erasure side of per-decision raw storage.
 *
 * A decision's raw objects live under its own prefix, so erasing them is
 * deleting that prefix, and what decides whether a prefix may be deleted is
 * the state of the one row it belongs to: erased, or never written. A live
 * decision's prefix is never touched here, whatever asked for the sweep.
 *
 * Objects in the layout that came before (one content-addressed key per
 * source, shared by every decision served the same bytes) cannot be deleted
 * for one decision on its word alone. The source-wide legacy sweep deletes
 * them once it has proven nothing live names them, and an erased decision's
 * entry stays until it has.
 */

type CaseLawRawOwner = {
  decisionId: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
};

const documentOwner = ({ decisionId, sourceId }: CaseLawRawOwner) => ({
  family: RAW_SOURCE_FAMILY.CASE_LAW,
  sourceId,
  documentId: decisionId,
});

type EnqueueCaseLawRawSweepOptions = CaseLawRawOwner & {
  /** When the sweeper first looks at the entry. */
  firstAttemptAt: Date;
  /** Before this, the entry is not retired, however clean the prefix. */
  settleAfter: Date;
};

/**
 * Record that decisions' raw prefixes are owed a sweep, in the transaction
 * that learned it, one statement for all of them. Each merges with an entry
 * already there: the earliest attempt and the latest settle time. The
 * decisions must be distinct.
 */
export const enqueueCaseLawRawSweepsTx = async (
  tx: Transaction,
  entries: readonly EnqueueCaseLawRawSweepOptions[],
): Promise<void> => {
  if (entries.length === 0) {
    return;
  }
  // audit: skip — erasure bookkeeping; the erasure itself is audited in
  // case_law_index_jobs by its caller
  await tx
    .insert(caseLawRawSweeps)
    .values(
      entries.map(({ decisionId, sourceId, firstAttemptAt, settleAfter }) => ({
        decisionId,
        sourceId,
        settleAfter,
        nextAttemptAt: firstAttemptAt,
      })),
    )
    .onConflictDoUpdate({
      target: caseLawRawSweeps.decisionId,
      ...replayWrite(caseLawRawSweeps, {
        settleAfter: sql`GREATEST(${caseLawRawSweeps.settleAfter}, excluded.settle_after)`,
        nextAttemptAt: sql`LEAST(${caseLawRawSweeps.nextAttemptAt}, excluded.next_attempt_at)`,
      }),
    });
};

/** {@link enqueueCaseLawRawSweepsTx} for one decision. */
export const enqueueCaseLawRawSweepTx = async (
  tx: Transaction,
  entry: EnqueueCaseLawRawSweepOptions,
): Promise<void> => {
  await enqueueCaseLawRawSweepsTx(tx, [entry]);
};

/** A settle time counted from now. */
export const rawSweepSettleAfter = (): Date =>
  new Date(
    Temporal.Now.instant().epochMilliseconds + RAW_SOURCE_ERASURE_SETTLE_MS,
  );

/** Which state of its decision a raw prefix is in. */
export const RAW_PREFIX_STATE = {
  /** A row that is not erased owns it: never swept. */
  LIVE: "live",
  /**
   * No row, but a publisher identity reserves the id for one: a retry of
   * the insert may still land under it.
   */
  RESERVED: "reserved",
  /** An erased row: nothing may keep it. */
  ERASED: "erased",
  /** No row and no reservation: nothing will ever own it. */
  ORPHANED: "orphaned",
} as const;

export type RawPrefixState =
  (typeof RAW_PREFIX_STATE)[keyof typeof RAW_PREFIX_STATE];

/** The state of every named decision, in two indexed reads. */
export const readRawPrefixStates = async (
  tx: Transaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<Map<SafeId<"caseLawDecision">, RawPrefixState>> => {
  const states = new Map<SafeId<"caseLawDecision">, RawPrefixState>();
  if (decisionIds.length === 0) {
    return states;
  }
  const rows = await tx
    .select({
      id: caseLawDecisions.id,
      redactedAt: caseLawDecisions.redactedAt,
    })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, [...decisionIds]));
  const reserved = await tx
    .selectDistinct({ decisionId: caseLawDecisionSourceIdentities.decisionId })
    .from(caseLawDecisionSourceIdentities)
    .where(
      inArray(caseLawDecisionSourceIdentities.decisionId, [...decisionIds]),
    );
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const reservedIds = new Set(reserved.map(({ decisionId }) => decisionId));
  for (const decisionId of decisionIds) {
    const row = rowById.get(decisionId);
    if (row !== undefined) {
      states.set(
        decisionId,
        row.redactedAt === null
          ? RAW_PREFIX_STATE.LIVE
          : RAW_PREFIX_STATE.ERASED,
      );
    } else {
      states.set(
        decisionId,
        reservedIds.has(decisionId)
          ? RAW_PREFIX_STATE.RESERVED
          : RAW_PREFIX_STATE.ORPHANED,
      );
    }
  }
  return states;
};

type LegacyReferencesOptions = {
  sourceId: SafeId<"caseLawSource">;
  /** Rows of each kind to read at most. */
  limit: number;
};

/**
 * The live decisions of the source that still name a legacy key.
 *
 * A legacy object is shared by content, so the only way to know nothing
 * live needs one is that nothing live names that layout at all: a row's
 * pointer names its payload, and the payload names its files, and a row
 * whose pointer is under its own prefix has had its files moved there too
 * (the write and the layout backfill both copy them in before they point
 * the row at the payload). Packed envelopes are managed by the pack owner.
 * The predicate is the partial index's own, so the probe reads only the
 * source's live legacy pointers.
 */
export const liveLegacyReferenceQuery = (
  tx: Transaction,
  { sourceId, limit }: LegacyReferencesOptions,
) =>
  tx
    .select({
      id: caseLawDecisions.id,
      key: caseLawDecisions.sourceRawS3Key,
      textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
    })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        liveCaseLawLegacyReferenceSql({
          decisionId: caseLawDecisions.id,
          redactedAt: caseLawDecisions.redactedAt,
          sourceId: caseLawDecisions.sourceId,
          sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
        }),
      ),
    )
    .limit(limit);

/** What kind of stored row still names an object of the older layout. */
export const LEGACY_REFERENCE_HOLDER = {
  DECISION: "decision",
  /** Its text is withdrawn, and the layout pass does not move it. */
  WITHDRAWN_DECISION: "withdrawn-decision",
  /** A publisher identity, named by its publisher document id. */
  IDENTITY: "identity",
  /** A supplement, named by its publisher document id. */
  SUPPLEMENT: "supplement",
} as const;

export type LegacyReference = {
  holder: (typeof LEGACY_REFERENCE_HOLDER)[keyof typeof LEGACY_REFERENCE_HOLDER];
  id: string;
  key: string;
};

/**
 * The stored rows of a source that name an object of the older layout, up to
 * `limit` of each kind: live decisions, and the publisher identities and
 * supplements that keep a raw key of their own.
 */
export const listLegacyReferences = async (
  tx: Transaction,
  { sourceId, limit }: LegacyReferencesOptions,
): Promise<LegacyReference[]> => {
  const decisions = await liveLegacyReferenceQuery(tx, { sourceId, limit });
  const sourceWide = (column: SQLWrapper) => {
    const prefix = legacyCaseLawRawPrefix(sourceId);
    return sql`starts_with(${column}, ${prefix}) AND NOT starts_with(${column}, ${`${prefix}documents/`})`;
  };
  const identities = await tx
    .select({
      id: caseLawDecisionSourceIdentities.sourceDocumentId,
      key: caseLawDecisionSourceIdentities.sourceRawS3Key,
    })
    .from(caseLawDecisionSourceIdentities)
    .where(
      and(
        eq(caseLawDecisionSourceIdentities.sourceId, sourceId),
        sourceWide(caseLawDecisionSourceIdentities.sourceRawS3Key),
      ),
    )
    .limit(limit);
  const supplements = await tx
    .select({
      id: caseLawDecisionSupplements.sourceDocumentId,
      key: caseLawDecisionSupplements.sourceRawS3Key,
    })
    .from(caseLawDecisionSupplements)
    .where(
      and(
        eq(caseLawDecisionSupplements.sourceId, sourceId),
        sourceWide(caseLawDecisionSupplements.sourceRawS3Key),
      ),
    )
    .limit(limit);
  const named = (
    holder: LegacyReference["holder"],
    { id, key }: { id: string; key: string | null },
  ): LegacyReference => ({
    holder,
    id,
    key: key ?? panic("A legacy reference names no key"),
  });
  return [
    ...decisions.map((row) =>
      named(
        row.textWithdrawnAt === null
          ? LEGACY_REFERENCE_HOLDER.DECISION
          : LEGACY_REFERENCE_HOLDER.WITHDRAWN_DECISION,
        row,
      ),
    ),
    ...identities.map((row) => named(LEGACY_REFERENCE_HOLDER.IDENTITY, row)),
    ...supplements.map((row) => named(LEGACY_REFERENCE_HOLDER.SUPPLEMENT, row)),
  ];
};

export type CaseLawRawSweepOutcome =
  | { type: typeof RAW_PREFIX_STATE.LIVE }
  | { type: typeof RAW_PREFIX_STATE.RESERVED }
  | {
      type: "swept";
      /**
       * Whether the source still holds objects of the older, source-wide
       * layout. The decision may have been served bytes stored there, and
       * they are deleted only by the source-wide legacy sweep, so until
       * that has run the entry is kept and the erasure is not complete.
       */
      legacy: "none" | "pending";
    }
  /**
   * The prefix held more than one bounded pass deletes. The entry stays, so
   * the sweeper returns to it.
   */
  | { type: "incomplete"; error: RawDocumentErasureIncompleteError };

type SweepCaseLawRawDecisionOptions = CaseLawRawOwner & {
  scopedDb: ScopedDb;
  signal: AbortSignal;
};

/** Keys a check for remaining older-layout objects reads at most. */
const LEGACY_PRESENCE_PAGE = 10;

/**
 * Whether the source still holds any object of the older layout. Read one
 * level deep, where those keys sit; an inconclusive page answers yes.
 */
const sourceHoldsLegacyRawObjects = async (
  sourceId: string,
  signal: AbortSignal,
): Promise<boolean> => {
  const page = await listS3ObjectPage({
    prefix: legacyCaseLawRawPrefix(sourceId),
    startAfter: null,
    delimiter: "/",
    maxKeys: LEGACY_PRESENCE_PAGE,
    signal,
  });
  return (
    page.truncated ||
    page.objects.some(({ key }) => isLegacyCaseLawRawKey(key, sourceId))
  );
};

/**
 * Sweep one decision's raw objects, if its state allows it: the one path
 * that deletes a decision's raw prefix, shared by the erasure and by the
 * sweeper that follows it up. Repeating it from any point is harmless.
 *
 * A decision that is live or reserved is not touched, and its entry is
 * dropped in a transaction that holds the row against a concurrent
 * erasure, so an erasure's own entry is never dropped for a state that
 * erasure has just ended.
 *
 * An erased or never-written decision's prefix is deleted. Objects of the
 * older layout are not: they are shared by content, so none is deleted on
 * one decision's word; the source-wide legacy sweep deletes them once it has
 * proven nothing live names them. The entry stays, and the erasure reads
 * as pending, until the source holds none. It is retired only after its
 * settle time, by which every write that started before it is over.
 */
export const sweepCaseLawRawDecision = async ({
  scopedDb,
  signal,
  ...owner
}: SweepCaseLawRawDecisionOptions): Promise<CaseLawRawSweepOutcome> => {
  const { decisionId } = owner;
  const admission = await scopedDb(async (tx) => {
    // Erasure takes this row FOR UPDATE and writes its entry in the same
    // transaction, so the state read here holds until the entry is gone.
    const row = await shareCaseLawDecisionRawPointers({
      tx,
      decisions: caseLawDecisions,
      decisionId,
    });
    const state =
      (await readRawPrefixStates(tx, [decisionId])).get(decisionId) ??
      panic("Raw prefix state lost");
    if (
      state === RAW_PREFIX_STATE.LIVE ||
      state === RAW_PREFIX_STATE.RESERVED
    ) {
      // The row or reservation has overtaken the sweep.
      await tx
        .delete(caseLawRawSweeps)
        .where(eq(caseLawRawSweeps.decisionId, decisionId));
      return { type: state } as const;
    }

    // A linked identity's raw objects stay under the decision it was moved from.
    const identities = await tx
      .select({
        decisionId: caseLawDecisionSourceIdentities.decisionId,
        movedFrom: caseLawDecisionAliasMovedIdentities.retiredDecisionId,
        sourceId: caseLawDecisionSourceIdentities.sourceId,
        raw: caseLawDecisionSourceIdentities.sourceRawS3Key,
      })
      .from(caseLawDecisionSourceIdentities)
      .leftJoin(
        caseLawDecisionAliasMovedIdentities,
        and(
          eq(
            caseLawDecisionAliasMovedIdentities.sourceId,
            caseLawDecisionSourceIdentities.sourceId,
          ),
          eq(
            caseLawDecisionAliasMovedIdentities.sourceDocumentId,
            caseLawDecisionSourceIdentities.sourceDocumentId,
          ),
        ),
      )
      .where(eq(caseLawDecisionSourceIdentities.decisionId, decisionId));
    await writeCaseLawRedactionTombstonesTx(tx, {
      decisionId,
      addresses: [
        row?.raw,
        row?.parsedRaw,
        ...identities.map(({ raw }) => raw),
      ],
    });
    return { type: "sweep", identities } as const;
  });
  if (admission.type !== "sweep") {
    return { type: admission.type };
  }
  const identityOwners = admission.identities.map(
    ({ decisionId: ownerId, movedFrom, sourceId }) => ({
      decisionId: movedFrom ?? ownerId,
      sourceId,
    }),
  );
  const rawOwners = new Map(
    [owner, ...identityOwners].map((rawOwner) => [
      `${rawOwner.decisionId}:${rawOwner.sourceId}`,
      rawOwner,
    ]),
  );
  const erased = await Promise.all(
    [...rawOwners.values()].map(
      async (rawOwner) =>
        await eraseRawDocument({
          ...documentOwner(rawOwner),
          signal,
        }),
    ),
  );
  const failed = erased.find(Result.isError);
  if (failed !== undefined && Result.isError(failed)) {
    return { type: "incomplete", error: failed.error };
  }
  const legacy = (
    await Promise.all(
      [...new Set([...rawOwners.values()].map(({ sourceId }) => sourceId))].map(
        async (sourceId) => await sourceHoldsLegacyRawObjects(sourceId, signal),
      ),
    )
  ).some(Boolean)
    ? "pending"
    : "none";
  if (legacy === "none") {
    await scopedDb(async (tx) => {
      await tx
        .delete(caseLawRawSweeps)
        .where(
          and(
            eq(caseLawRawSweeps.decisionId, decisionId),
            lte(caseLawRawSweeps.settleAfter, sql`now()`),
          ),
        );
    });
  }
  return { type: "swept", legacy };
};

const RETRY_UNIT_MS = 60 * 1000;

type ReconcileCaseLawRawSweepsOptions = {
  scopedDb: ScopedDb;
  limit: number;
  signal: AbortSignal;
};

export type ReconcileCaseLawRawSweepsResult = {
  claimed: number;
  swept: number;
  failed: number;
  legacyPending: number;
};

/**
 * Drain due sweeps, bounded. Claiming pushes each entry's next attempt out
 * before any object is touched, with `SKIP LOCKED` so scheduler replicas
 * never take the same entry, and never earlier than its settle time: the
 * sweep after that is the one that may retire it.
 */
export const reconcileCaseLawRawSweeps = async ({
  scopedDb,
  limit,
  signal,
}: ReconcileCaseLawRawSweepsOptions): Promise<ReconcileCaseLawRawSweepsResult> => {
  if (!Number.isInteger(limit) || limit < 1) {
    return panic("Raw sweep limit must be a positive integer");
  }
  signal.throwIfAborted();
  const claimed = await scopedDb(async (tx) => {
    const rows = await tx
      .select({
        decisionId: caseLawRawSweeps.decisionId,
        sourceId: caseLawRawSweeps.sourceId,
      })
      .from(caseLawRawSweeps)
      .where(lte(caseLawRawSweeps.nextAttemptAt, sql`now()`))
      .orderBy(
        asc(caseLawRawSweeps.nextAttemptAt),
        asc(caseLawRawSweeps.decisionId),
      )
      .limit(limit)
      .for("update", { skipLocked: true });
    if (rows.length > 0) {
      const write = replayWrite(caseLawRawSweeps, {
        attemptCount: sql`${caseLawRawSweeps.attemptCount} + 1`,
        nextAttemptAt: sql`GREATEST(
            ${caseLawRawSweeps.settleAfter},
            now() + LEAST(
              ${DAY_IN_MS},
              ${RETRY_UNIT_MS} * POWER(2, LEAST(${caseLawRawSweeps.attemptCount}, 11))
            ) * interval '1 millisecond'
          )`,
      });
      await tx
        .update(caseLawRawSweeps)
        .set(write.set)
        .where(
          and(
            write.setWhere,
            inArray(
              caseLawRawSweeps.decisionId,
              rows.map(({ decisionId }) => decisionId),
            ),
          ),
        );
    }
    return rows;
  });

  const result: ReconcileCaseLawRawSweepsResult = {
    claimed: claimed.length,
    swept: 0,
    failed: 0,
    legacyPending: 0,
  };
  const sweep = async (owner: CaseLawRawOwner) =>
    await Result.tryPromise({
      try: async () =>
        await sweepCaseLawRawDecision({ ...owner, scopedDb, signal }),
      catch: (cause) => cause,
    });
  for (const owner of claimed) {
    signal.throwIfAborted();
    // One sweep at a time keeps listings and deletes within the store's limits.
    const swept = await sweep(owner);
    const outcome =
      Result.isOk(swept) && swept.value.type === "incomplete"
        ? Result.err(swept.value.error)
        : swept;
    if (Result.isError(outcome)) {
      result.failed += 1;
      captureError(
        outcome.error,
        handlerErrorContext(
          "legalsearch.reconcileCaseLawRawSweeps.outcome_error",
          {
            decisionId: owner.decisionId,
            prefix: rawDocumentPrefix(documentOwner(owner)),
            step: "reconcileCaseLawRawSweeps.sweep",
          },
        ),
      );
      continue;
    }
    if (outcome.value.type === "swept") {
      result.swept += 1;
      if (outcome.value.legacy === "pending") {
        result.legacyPending += 1;
      }
    }
  }
  return result;
};
