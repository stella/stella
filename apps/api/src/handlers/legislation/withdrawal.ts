import { panic } from "better-result";
import { and, asc, eq } from "drizzle-orm";

import type { LEGISLATION_WINDOW_DISPOSITION_BASES } from "@stll/api-contract/legislation-expression";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { legislationDocuments } from "@/api/db/schema";
import {
  confirmLegislationObservationTx,
  declareWriterContract,
  type LegislationObservation,
} from "@/api/handlers/legislation/ingestion";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockActiveCorpusProjectionSourceByIdTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { stripDangerousChars } from "@/api/lib/legal-search/corpus-sanitize";
import { versionChangeWorkKey } from "@/api/lib/legal-search/legislation-version-changes";
import type { LegislationVersionWork } from "@/api/lib/legal-search/legislation-version-changes";
import { recoverVersionChanges } from "@/api/lib/legal-search/legislation-version-changes-recovery";

/**
 * Withdrawing stored legislation versions: the tombstone a census writes for
 * a version its publisher no longer lists. The row keeps its UUID, its window
 * and its payload, so it stays openable by id and a later live listing
 * restores it in place (`processLegislationDocument`); no read may treat it
 * as in force and no search may find it.
 */

/** Why a stored version is withdrawn. */
type LegislationWithdrawalBasis =
  (typeof LEGISLATION_WINDOW_DISPOSITION_BASES)["withdrawn"][number];

/** The most withdrawals one call applies. */
export const LEGISLATION_WITHDRAWAL_BATCH_LIMIT = 100;

/** One stored version to withdraw, as the census observed it. */
export type LegislationWithdrawal = {
  sourceId: SafeId<"legislationSource">;
  eli: string;
  language: string;
  /** The version's `publisher_expression_id`: withdrawal is by id only. */
  publisherId: string;
  basis: LegislationWithdrawalBasis;
  /**
   * The row's `payload_revision` and `source_hash` when the census read it.
   * The withdrawal applies only while the row still carries both, so it
   * cannot overwrite a write that changed the row after that read: a changed
   * payload or window moves the revision, and a changed field of any other
   * kind moves the hash. Observation order also covers identical listings.
   */
  observedPayloadRevision: bigint;
  observedSourceHash: string | null;
};

/** What a withdrawal is checked against, whichever key found its row. */
type WithdrawalCheck = Pick<
  LegislationWithdrawal,
  "sourceId" | "basis" | "observedPayloadRevision" | "observedSourceHash"
>;

/** One stored row to withdraw by its own id, as a census of the source read it. */
export type LegislationDocumentWithdrawal = WithdrawalCheck & {
  id: SafeId<"legislationDocument">;
};

type LegislationWithdrawalOutcome =
  /** Withdrawn now; its search projection is erased with it. */
  | { type: "withdrawn"; id: SafeId<"legislationDocument"> }
  /** Already withdrawn on this basis: a replayed withdrawal. */
  | { type: "unchanged"; id: SafeId<"legislationDocument"> }
  /** The row changed after the census read it; nothing was written. */
  | {
      type: "stale";
      id: SafeId<"legislationDocument">;
      payloadRevision: bigint;
      sourceHash: string | null;
    }
  /** No stored version carries the id. */
  | { type: "missing" };

/**
 * The stored version a withdrawal names. Bounded by its work: every key but
 * the id is the work's, reached through the identifier's index.
 */
export const withdrawalTargetQuery = (
  tx: Transaction,
  withdrawal: Pick<
    LegislationWithdrawal,
    "sourceId" | "eli" | "language" | "publisherId"
  >,
) =>
  tx
    .select({ id: legislationDocuments.id })
    .from(legislationDocuments)
    .where(
      and(
        eq(legislationDocuments.eli, withdrawal.eli),
        eq(legislationDocuments.sourceId, withdrawal.sourceId),
        eq(legislationDocuments.language, withdrawal.language),
        eq(legislationDocuments.publisherExpressionId, withdrawal.publisherId),
      ),
    )
    // Deterministic should a duplicate ever exist.
    .orderBy(asc(legislationDocuments.id))
    .limit(1);

/**
 * Withdraw the version the lookup found, and bring its desired search
 * projection to the erase in the same transaction: nothing later re-derives
 * it, so a withdrawal committed without it would stay searchable. A version
 * gone since the lookup is `missing`, like one never stored.
 */
const withdrawTarget = async (
  tx: Transaction,
  id: SafeId<"legislationDocument">,
  withdrawal: WithdrawalCheck & { order: bigint },
): Promise<LegislationWithdrawalOutcome> => {
  await declareWriterContract(tx);
  const subject = { family: "legislation", entityId: id } as const;
  // The source before the row, in the order every legislation writer takes
  // them. The source is locked by its id, so a version deleted since the
  // lookup is found missing by the row lock below instead of failing here.
  const projectionLock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
    family: "legislation",
    sourceId: withdrawal.sourceId,
  });
  const row = (
    await tx
      .select({
        sourceObservationOrder: legislationDocuments.sourceObservationOrder,
        payloadRevision: legislationDocuments.payloadRevision,
        sourceHash: legislationDocuments.sourceHash,
        windowDisposition: legislationDocuments.windowDisposition,
        windowDispositionBasis: legislationDocuments.windowDispositionBasis,
      })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.id, id))
      .for("update")
  ).at(0);
  if (row === undefined) {
    return { type: "missing" };
  }
  const replayed =
    row.windowDisposition === "withdrawn" &&
    row.windowDispositionBasis === withdrawal.basis;
  if (
    row.sourceObservationOrder > withdrawal.order ||
    (!replayed &&
      (row.sourceObservationOrder === withdrawal.order ||
        row.payloadRevision !== withdrawal.observedPayloadRevision ||
        row.sourceHash !== withdrawal.observedSourceHash))
  ) {
    return {
      type: "stale",
      id,
      payloadRevision: row.payloadRevision,
      sourceHash: row.sourceHash,
    };
  }
  if (replayed && row.sourceObservationOrder < withdrawal.order) {
    await confirmLegislationObservationTx(tx, {
      documentId: id,
      order: withdrawal.order,
    });
  } else if (!replayed) {
    // The row lock protects the census comparison through this write.
    // audit: skip — background corpus census for a public version
    await tx
      .update(legislationDocuments)
      .set({
        sourceObservationOrder: withdrawal.order,
        windowDisposition: "withdrawn",
        windowDispositionBasis: withdrawal.basis,
      })
      .where(eq(legislationDocuments.id, id));
  }
  // Also on a replayed withdrawal: one recorded without its projection is
  // erased by the next.
  if (projectionLock !== null) {
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock: projectionLock,
      subject,
    });
  }
  return { type: replayed ? "unchanged" : "withdrawn", id };
};

/** The stored row a withdrawal names, and its Work. */
type FoundVersion = {
  id: SafeId<"legislationDocument">;
  eli: string;
  language: string;
};

type WithdrawFoundOptions<W extends WithdrawalCheck> = {
  withdrawals: readonly W[];
  scopedDb: ScopedDb;
  observation: LegislationObservation;
  /** The row the withdrawal names, or undefined when none is stored. */
  find: (tx: Transaction, withdrawal: W) => Promise<FoundVersion | undefined>;
};

/**
 * Withdraw each row `find` names, each under a compare-and-set on what the
 * census read. Idempotent: a replayed withdrawal is `unchanged`, and a stale
 * one writes nothing. One short transaction per row, so one row's outcome
 * never depends on another's.
 */
const withdrawFound = async <W extends WithdrawalCheck>({
  withdrawals,
  scopedDb,
  observation,
  find,
}: WithdrawFoundOptions<W>): Promise<LegislationWithdrawalOutcome[]> => {
  if (withdrawals.length > LEGISLATION_WITHDRAWAL_BATCH_LIMIT) {
    return panic("too many legislation withdrawals in one batch", {
      count: withdrawals.length,
      limit: LEGISLATION_WITHDRAWAL_BATCH_LIMIT,
    });
  }
  if (withdrawals.some(({ sourceId }) => sourceId !== observation.sourceId)) {
    return panic("Legislation withdrawal belongs to another source");
  }
  const outcomes: LegislationWithdrawalOutcome[] = [];
  const affectedWorks = new Map<string, LegislationVersionWork>();
  for (const withdrawal of withdrawals) {
    // Found before the transaction that locks it, so a version removed in
    // between is a `missing` outcome rather than a failed batch.
    // db-await-in-loop: one lookup per version, bounded by the batch limit
    const target = await scopedDb(async (tx) => await find(tx, withdrawal));
    if (target === undefined) {
      outcomes.push({ type: "missing" });
      continue;
    }
    // db-await-in-loop: one short transaction per version, bounded by the batch limit
    const outcome = await scopedDb(
      async (tx) =>
        await withdrawTarget(tx, target.id, {
          sourceId: withdrawal.sourceId,
          basis: withdrawal.basis,
          observedPayloadRevision: withdrawal.observedPayloadRevision,
          observedSourceHash: withdrawal.observedSourceHash,
          order: observation.order,
        }),
    );
    outcomes.push(outcome);
    switch (outcome.type) {
      case "withdrawn":
      case "unchanged": {
        const work = {
          sourceId: withdrawal.sourceId,
          eli: target.eli,
          language: target.language,
        };
        affectedWorks.set(versionChangeWorkKey(work), work);
        break;
      }
      case "stale":
      case "missing":
        break;
      default:
        outcome satisfies never;
        panic("Unhandled legislation withdrawal outcome");
    }
  }
  if (affectedWorks.size > 0) {
    await recoverVersionChanges({
      db: scopedDb,
      works: [...affectedWorks.values()],
    });
  }
  return outcomes;
};

/** Withdraw stored versions by the publisher's id (`withdrawFound`). */
export const withdrawLegislationVersions = async (
  withdrawals: readonly LegislationWithdrawal[],
  scopedDb: ScopedDb,
  observation: LegislationObservation,
): Promise<LegislationWithdrawalOutcome[]> =>
  await withdrawFound({
    withdrawals: withdrawals.map((raw) => ({
      ...raw,
      eli: stripDangerousChars(raw.eli),
      publisherId: stripDangerousChars(raw.publisherId),
    })),
    scopedDb,
    observation,
    find: async (tx, withdrawal) =>
      (await withdrawalTargetQuery(tx, withdrawal))
        .map(({ id }) => ({
          id,
          eli: withdrawal.eli,
          language: withdrawal.language,
        }))
        .at(0),
  });

/**
 * Withdraw stored rows by their own id (`withdrawFound`): the way to reach a
 * row that carries no publisher id, as every row of a legacy-window source
 * does, which `withdrawLegislationVersions` cannot name. A row of another
 * source is `missing`.
 */
export const withdrawLegislationDocuments = async (
  withdrawals: readonly LegislationDocumentWithdrawal[],
  scopedDb: ScopedDb,
  observation: LegislationObservation,
): Promise<LegislationWithdrawalOutcome[]> =>
  await withdrawFound({
    withdrawals,
    scopedDb,
    observation,
    find: async (tx, { id, sourceId }) =>
      (
        await tx
          .select({
            id: legislationDocuments.id,
            eli: legislationDocuments.eli,
            language: legislationDocuments.language,
          })
          .from(legislationDocuments)
          .where(
            and(
              eq(legislationDocuments.id, id),
              eq(legislationDocuments.sourceId, sourceId),
            ),
          )
          .limit(1)
      ).at(0),
  });
