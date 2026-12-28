import { panic, Result } from "better-result";
import {
  and,
  eq,
  getColumnTable,
  inArray,
  isNotNull,
  isNull,
  notExists,
  sql,
} from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

import { DAY_IN_MS } from "@stll/time";

import { anyOf } from "@/api/db/predicates";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS,
  caseLawCorpusPackRefs,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawRereadItems,
  legislationDocuments,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransactionAfter } from "@/api/lib/case-law/citation-graph-transaction";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  claimCaseLawCorpusUploadIntentCleanups,
  lockActiveCaseLawCorpusUploadIntents,
  lockCaseLawCorpusUploadIntentRows,
  lockCaseLawCorpusUploadReservationsOf,
  lockCaseLawDecisionRows,
  shareUnredactedCaseLawDecisionRows,
} from "@/api/lib/db/aggregate-lock";
import { runTransactionAfter } from "@/api/lib/db/fenced-transaction";
import {
  CorpusObjectNotDeletedError,
  isHoldableCorpusAddress,
  lockCorpusAddressesTx,
  readHeldCorpusAddressesTx,
  recordCorpusAddressHoldsTx,
  sendRecordedCorpusDeletes,
} from "@/api/lib/legal-search/corpus-address-holds";
import {
  type ActiveCorpusProjectionSourceLock,
  CorpusIndexProjectionSubjectMissingError,
  lockActiveCorpusProjectionSourceTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  PACKED_LOCATION_PREFIX,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import {
  CORPUS_PACK_PREFIX,
  PACK_MEMBER_KINDS,
} from "@/api/lib/legal-search/corpus-pack";
import type { PackMemberKind } from "@/api/lib/legal-search/corpus-pack";
import { packKeyOfPointerSql } from "@/api/lib/legal-search/corpus-pack-pointer-sql";
import type { WriteCorpusResult } from "@/api/lib/legal-search/corpus-storage";
import {
  corpusTombstoneReaderForTx,
  readCorpusCopyServiceTx,
  selectCorpusTombstones,
  writeCaseLawWithdrawalTombstonesTx,
} from "@/api/lib/legal-search/corpus-tombstones";
import {
  corpusUploadLeaseEnd,
  corpusUploadLeaseEndsMs,
  corpusUploadNow,
  corpusUploadTimeHasCome,
} from "@/api/lib/legal-search/corpus-upload-lease";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";

const CLEANUP_RETRY_MAX_DELAY_MS = DAY_IN_MS;
const CLEANUP_RETRY_UNIT_MS = 60 * 1000;

/**
 * How long before its reservations' lease a transfer stops. A request the
 * client gave up on can still be applied by the store; the margin lets it
 * land or fail before cleanup may take those reservations over.
 */
export const CORPUS_UPLOAD_TRANSFER_MARGIN_MS = 60 * 1000;

/**
 * Release reservations whose transfer may still be running: cleanup takes
 * them once their lease ends, when no transfer they covered can still land
 * (it stops `CORPUS_UPLOAD_TRANSFER_MARGIN_MS` before). Cleanup that ran
 * sooner could delete nothing yet and drop the only record of a write that
 * lands after it. A lapsed lease is due at once.
 */
const RELEASE_AT_LEASE_END = {
  status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
  nextCleanupAt: sql`${caseLawCorpusUploadIntents.leaseExpiresAt}`,
};

/**
 * Whether the decision has an active reservation, as a predicate a reader
 * places in its own statement. The status is written as a literal, not
 * bound: only then can PostgreSQL prove the partial index
 * `case_law_corpus_upload_intents_active_decision_uidx` from a generic plan.
 */
export const activeCaseLawCorpusUploadExistsSql = (
  decisionId: SQLWrapper,
): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM ${caseLawCorpusUploadIntents}
  WHERE ${caseLawCorpusUploadIntents.decisionId} = ${decisionId}
    AND ${caseLawCorpusUploadIntents.status} = ${sql.raw(
      `'${CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE}'`,
    )}
)`;

type CorpusUploadKeys = Pick<
  WriteCorpusResult,
  "astKey" | "sectionsKey" | "textKey"
>;

const corpusUploadKeys = ({
  astKey,
  sectionsKey,
  textKey,
}: CorpusUploadKeys): CorpusUploadKeys => ({ astKey, sectionsKey, textKey });

/**
 * The object-store addresses a reservation names, as `corpusAddress` lock
 * keys: its pack, or its standalone objects when it has none. A row's stored
 * keys are enqueued without a pack even when they are pack members. Those
 * name no object of their own: their pack belongs to its references.
 */
const corpusAddresses = ({
  packKey,
  astKey,
  sectionsKey,
  textKey,
}: CorpusUploadKeys & { packKey: string | null }): string[] =>
  packKey === null
    ? [textKey, sectionsKey, astKey].filter(
        (key) => !key.startsWith(PACKED_LOCATION_PREFIX),
      )
    : [packKey];

type CorpusUploadIntentCleanupPlan =
  /** Another reservation claims these addresses; ask again later. */
  | { type: "defer" }
  /**
   * Drop the reservation's row and remove `addresses`: the standalone
   * objects no live row points at, or the pack nothing else reaches into.
   */
  | { type: "release"; addresses: string[] };

type CorpusUploadIntentLiveness = {
  /** Addresses a decision row still points at. */
  currentKeys: ReadonlySet<string>;
  /** Addresses another reservation still claims. */
  activeKeys: ReadonlySet<string>;
  /**
   * Packs a decision row or another reservation still reaches into. A pack is
   * shared by the batch that wrote it, so its object may only be deleted once
   * nothing reaches into it at all.
   */
  referencedPackKeys: ReadonlySet<string>;
};

type PlannedCorpusUploadIntent = CorpusUploadKeys & {
  packKey: string | null;
};

/**
 * What a cleanup may do with one abandoned reservation.
 *
 * A reservation names addresses it wrote, or meant to write, before its
 * transfer ran. Reclaiming it is not an erasure: the bytes at those addresses
 * were never served to anyone, and the batch that retries re-derives exactly
 * the same addresses, so nothing here may deny them. What it may do is delete
 * objects nothing points at — the standalone keys a live row does not claim,
 * and the pack object itself once no row and no other reservation reaches
 * into it.
 *
 * The row goes either way. A reservation inside a pack that other rows still
 * use has nothing left to reclaim, and keeping it would put it back on the
 * retry path for ever.
 */
export const planCorpusUploadIntentCleanup = (
  intent: PlannedCorpusUploadIntent,
  { currentKeys, activeKeys, referencedPackKeys }: CorpusUploadIntentLiveness,
): CorpusUploadIntentCleanupPlan => {
  const rowKeys = [intent.astKey, intent.sectionsKey, intent.textKey];
  if (rowKeys.some((key) => activeKeys.has(key))) {
    return { type: "defer" };
  }
  const inUse = intent.packKey === null ? currentKeys : referencedPackKeys;
  return {
    type: "release",
    addresses: corpusAddresses(intent).filter((address) => !inUse.has(address)),
  };
};

/** One decision's share of a batch's pack, as the reservation records it. */
export type CaseLawCorpusUploadReservationInput = {
  contentHash: string;
  decisionId: SafeId<"caseLawDecision">;
  /**
   * Where this decision's three payloads will be: packed addresses when the
   * batch wrote members for it, the derived object keys when it contributed
   * none. Either way the reservation names exactly what the settlement will
   * store, so cleanup owns it.
   */
  written: WriteCorpusResult;
  /** The pack those addresses belong to, or null for object keys. */
  packKey: string | null;
  /**
   * `transfer`: this batch writes the objects. `row`: the settlement keeps
   * addresses read from the row earlier, and nothing is written.
   */
  origin: "transfer" | "row";
};

export type ReserveCaseLawCorpusUploadIntentResult =
  | {
      intentId: SafeId<"caseLawCorpusUploadIntent">;
      type: "reserved";
      written: WriteCorpusResult;
      /**
       * Its transfer must be over `CORPUS_UPLOAD_TRANSFER_MARGIN_MS` before
       * this (`corpusUploadLeaseEndsMs`).
       */
      leaseEndsMs: number;
    }
  /**
   * Another writer holds the decision's reservation, for what is left of its
   * lease by the database's clock at most; null where that writer settled
   * while this one asked.
   */
  | { type: "busy"; leaseRemainingMs: number | null }
  /** An address it would write is being removed (`corpus-address-holds.ts`). */
  | { type: "held" }
  /** The row has left the pack this write would keep it in; read it again. */
  | { type: "moved" }
  /** Readers refuse a pack member it would point at; store it elsewhere. */
  | { type: "denied" }
  | { type: "redacted" };

type ReserveCaseLawCorpusUploadIntentsOptions = {
  reservations: readonly CaseLawCorpusUploadReservationInput[];
  scopedDb: ScopedDb;
};

type ReserveStoredCaseLawCorpusUploadIntentsOptions =
  ReserveCaseLawCorpusUploadIntentsOptions & {
    /**
     * Names the one piece of work these are reserved for, the same each time
     * it is started: it takes its own reservations over, left by a process
     * that stopped without releasing them. Only for work that runs once at a
     * time. A writer that names none waits for another's lease to end.
     */
    reservedFor?: string;
  };

const intentValues = (
  reservation: CaseLawCorpusUploadReservationInput,
  intentId: SafeId<"caseLawCorpusUploadIntent">,
  reservedFor: string | null,
) => ({
  id: intentId,
  decisionId: reservation.decisionId,
  textS3Key: reservation.written.textKey,
  normalizedS3Key: reservation.written.sectionsKey,
  astS3Key: reservation.written.astKey,
  packKey: reservation.packKey,
  reservedFor,
  leaseExpiresAt: corpusUploadLeaseEnd(),
});

const reservationAddresses = ({
  packKey,
  written,
}: CaseLawCorpusUploadReservationInput): string[] =>
  corpusAddresses({ packKey, ...corpusUploadKeys(written) });

/**
 * Whether a write that keeps its row's packed addresses would put back some
 * the row has since left. Nothing kept that pack in storage in between.
 */
const leftItsPack = (
  { origin, packKey, written }: CaseLawCorpusUploadReservationInput,
  row: Record<"text" | "sections" | "ast", string | null>,
): boolean =>
  origin === "row" &&
  packKey !== null &&
  (row.text !== written.textKey ||
    row.sections !== written.sectionsKey ||
    row.ast !== written.astKey);

/** The `corpusAddress` locks of a batch's reservations, as a transaction's first. */
const lockReservationAddresses =
  (reservations: readonly CaseLawCorpusUploadReservationInput[]) =>
  async (tx: Transaction): Promise<void> => {
    await lockCorpusAddressesTx(tx, reservations.flatMap(reservationAddresses));
  };

/**
 * The decisions whose addresses are being removed. Asked under
 * {@link lockReservationAddresses}: the object a transfer would find there,
 * or put there, can still go.
 */
const readHeldReservationsTx = async (
  tx: Transaction,
  reservations: readonly CaseLawCorpusUploadReservationInput[],
): Promise<ReadonlySet<SafeId<"caseLawDecision">>> => {
  const held = await readHeldCorpusAddressesTx(
    tx,
    reservations.flatMap(reservationAddresses),
  );
  return new Set(
    reservations
      .filter((reservation) =>
        reservationAddresses(reservation).some((address) => held.has(address)),
      )
      .map(({ decisionId }) => decisionId),
  );
};

/**
 * The decisions that would point at a pack member readers refuse. A member's
 * address follows from its pack's content, so the same batch stored again gets
 * the addresses of the first one, denials included. A denial is written under
 * the decision's row lock; the caller holds that lock, or knows there is no row.
 */
const readDeniedReservationsTx = async (
  tx: Transaction,
  reservations: readonly Pick<
    CaseLawCorpusUploadReservationInput,
    "decisionId" | "written"
  >[],
): Promise<ReadonlySet<SafeId<"caseLawDecision">>> => {
  const denied = await corpusTombstoneReaderForTx(tx)(
    reservations.flatMap(({ written }) =>
      Object.values(corpusUploadKeys(written)),
    ),
  );
  return new Set(
    reservations
      .filter(({ written }) =>
        Object.values(corpusUploadKeys(written)).some((key) => denied.has(key)),
      )
      .map(({ decisionId }) => decisionId),
  );
};

export type CaseLawCorpusUploadReservations = Map<
  SafeId<"caseLawDecision">,
  ReserveCaseLawCorpusUploadIntentResult
>;

type UnreservableDecisionsOptions = {
  byDecision: ReadonlyMap<
    SafeId<"caseLawDecision">,
    CaseLawCorpusUploadReservationInput
  >;
  /** The batch's decisions, in the order their rows are locked in. */
  decisionIds: readonly SafeId<"caseLawDecision">[];
};

/**
 * Lock the batch's decisions and say which of them may not be reserved:
 * redacted or missing ones, ones whose row left the pack the write would keep,
 * ones whose addresses readers refuse, and ones whose addresses are being
 * removed.
 */
const readUnreservableDecisionsTx = async (
  tx: Transaction,
  { byDecision, decisionIds }: UnreservableDecisionsOptions,
): Promise<CaseLawCorpusUploadReservations> => {
  const outcomes: CaseLawCorpusUploadReservations = new Map();
  const live = await shareUnredactedCaseLawDecisionRows({ tx, decisionIds });
  for (const decisionId of decisionIds) {
    if (!live.has(decisionId)) {
      outcomes.set(decisionId, { type: "redacted" });
    }
  }
  if (live.size === 0) {
    return outcomes;
  }

  // Under the locks just taken, so the pointers stay as read.
  const decisions = await tx
    .select({
      id: caseLawDecisions.id,
      text: caseLawDecisions.textS3Key,
      sections: caseLawDecisions.normalizedS3Key,
      ast: caseLawDecisions.astS3Key,
    })
    .from(caseLawDecisions)
    .where(
      inArray(
        caseLawDecisions.id,
        decisionIds.filter((decisionId) => live.has(decisionId)),
      ),
    );
  const held = await readHeldReservationsTx(tx, [...byDecision.values()]);
  const denied = await readDeniedReservationsTx(tx, [...byDecision.values()]);
  for (const row of decisions) {
    const reservation = byDecision.get(row.id) ?? panic("Reservation lost");
    if (leftItsPack(reservation, row)) {
      outcomes.set(row.id, { type: "moved" });
    } else if (denied.has(row.id)) {
      // Before the hold: what it needs is another address, not this one later.
      outcomes.set(row.id, { type: "denied" });
    } else if (held.has(row.id)) {
      outcomes.set(row.id, { type: "held" });
    }
  }
  return outcomes;
};

/**
 * Reserve the exact addresses of a whole batch before its transfer.
 *
 * One transaction for the batch, not one per decision: the reservations are
 * what makes an upload discoverable if it lands and its row does not, and a
 * batch that reserved half its decisions before failing would leave the rest
 * of its pack owned by nobody. `FOR SHARE` on the decisions serializes the
 * reservation with redaction's `FOR UPDATE` fence, so either the upload is
 * durable for cancellation or the tombstone prevents it starting. The rows
 * are taken in id order, so two batches that overlap queue behind each other
 * instead of deadlocking.
 *
 * A decision's one active reservation is taken over once its lease has
 * ended, or before that by the work it was reserved for (`reservedFor`). What
 * the earlier transfer may still land stays owned either way: the same
 * addresses take the same bytes under the renewed reservation, and other
 * ones are left to cleanup, due when the earlier lease ends.
 *
 * The failure is returned: a batch that could not reserve has an answer about
 * the page it was given, and its caller decides whether that holds a cursor.
 */
export const reserveCaseLawCorpusUploadIntents = async ({
  reservations,
  scopedDb,
  reservedFor,
}: ReserveStoredCaseLawCorpusUploadIntentsOptions): Promise<
  Result<CaseLawCorpusUploadReservations, unknown>
> => {
  if (reservations.length === 0) {
    return Result.ok(new Map());
  }
  const byDecision = new Map(
    reservations.map((reservation) => [reservation.decisionId, reservation]),
  );
  // Decision ids, not words: this fixes the order the reservations go in.
  const decisionIds = [...byDecision.keys()].toSorted((left, right) =>
    left < right ? -1 : 1,
  );
  // Under its addresses first, as a stage reserves and as cleanup deletes: a
  // staged pack has no row yet, so the row lock below cannot keep a cleanup
  // of the same addresses out. A source the runner fences ranks after them.
  const lockAddresses = lockReservationAddresses(reservations);

  return await Result.tryPromise({
    try: async () =>
      await runTransactionAfter(scopedDb, lockAddresses, async (tx) => {
        const outcomes = await readUnreservableDecisionsTx(tx, {
          byDecision,
          decisionIds,
        });
        const leaseEndsMs = corpusUploadLeaseEndsMs();
        const holder = reservedFor ?? null;
        const pending = decisionIds.filter(
          (decisionId) => !outcomes.has(decisionId),
        );
        if (pending.length === 0) {
          return outcomes;
        }
        const freshIds = new Map(
          pending.map((decisionId) => [
            decisionId,
            createSafeId<"caseLawCorpusUploadIntent">(),
          ]),
        );
        const inserted = await tx
          .insert(caseLawCorpusUploadIntents)
          .values(
            pending.map((decisionId) =>
              intentValues(
                byDecision.get(decisionId) ?? panic("Reservation lost"),
                freshIds.get(decisionId) ?? panic("Reserved intent id lost"),
                holder,
              ),
            ),
          )
          .onConflictDoNothing()
          .returning({
            id: caseLawCorpusUploadIntents.id,
            decisionId: caseLawCorpusUploadIntents.decisionId,
          });
        for (const { id, decisionId } of inserted) {
          outcomes.set(decisionId, {
            intentId: id,
            type: "reserved",
            written: (byDecision.get(decisionId) ?? panic("Reservation lost"))
              .written,
            leaseEndsMs,
          });
        }

        // Whatever the insert did not take already carries an active
        // reservation: either a live one (another writer owns the decision), or
        // one this batch may take over: an expired lease, or its own.
        const contended = pending.filter(
          (decisionId) => !outcomes.has(decisionId),
        );
        if (contended.length === 0) {
          return outcomes;
        }
        const active = await lockCaseLawCorpusUploadReservationsOf({
          tx,
          intents: caseLawCorpusUploadIntents,
          decisionIds: contended,
        });

        const renewed: SafeId<"caseLawCorpusUploadIntent">[] = [];
        const superseded: SafeId<"caseLawCorpusUploadIntent">[] = [];
        const replacements: SafeId<"caseLawDecision">[] = [];
        for (const row of active) {
          const reservation =
            byDecision.get(row.decisionId) ?? panic("Reservation lost");
          const own =
            reservedFor !== undefined && row.reservedFor === reservedFor;
          if (!own && row.leaseRemainingMs > 0) {
            outcomes.set(row.decisionId, {
              type: "busy",
              leaseRemainingMs: row.leaseRemainingMs,
            });
            continue;
          }
          const samePayload =
            row.textKey === reservation.written.textKey &&
            row.sectionsKey === reservation.written.sectionsKey &&
            row.astKey === reservation.written.astKey;
          if (samePayload) {
            renewed.push(row.id);
            outcomes.set(row.decisionId, {
              intentId: row.id,
              type: "reserved",
              written: reservation.written,
              leaseEndsMs,
            });
            continue;
          }
          superseded.push(row.id);
          replacements.push(row.decisionId);
        }
        for (const decisionId of contended) {
          if (!outcomes.has(decisionId)) {
            // The row carries no active reservation any more: another writer
            // settled between the insert and the lock.
            outcomes.set(decisionId, { type: "busy", leaseRemainingMs: null });
          }
        }

        if (renewed.length > 0) {
          const write = replayWrite(caseLawCorpusUploadIntents, {
            leaseExpiresAt: corpusUploadLeaseEnd(),
            reservedFor: holder,
          });
          await tx
            .update(caseLawCorpusUploadIntents)
            .set(write.set)
            .where(
              and(
                write.setWhere,
                inArray(caseLawCorpusUploadIntents.id, renewed),
              ),
            );
        }
        if (superseded.length > 0) {
          // The earlier reservation named other addresses; it keeps its row as a
          // cleanup target and stops being the decision's active one, which is
          // what lets the replacement below take the partial unique index.
          const write = replayWrite(
            caseLawCorpusUploadIntents,
            RELEASE_AT_LEASE_END,
          );
          await tx
            .update(caseLawCorpusUploadIntents)
            .set(write.set)
            .where(
              and(
                write.setWhere,
                inArray(caseLawCorpusUploadIntents.id, superseded),
              ),
            );
          await tx
            .insert(caseLawCorpusUploadIntents)
            .values(
              replacements.map((decisionId) =>
                intentValues(
                  byDecision.get(decisionId) ?? panic("Reservation lost"),
                  freshIds.get(decisionId) ?? panic("Reserved intent id lost"),
                  holder,
                ),
              ),
            );
          for (const decisionId of replacements) {
            outcomes.set(decisionId, {
              intentId:
                freshIds.get(decisionId) ?? panic("Reserved intent id lost"),
              type: "reserved",
              written: (byDecision.get(decisionId) ?? panic("Reservation lost"))
                .written,
              leaseEndsMs,
            });
          }
        }
        return outcomes;
      }),
    catch: (cause) => cause,
  });
};

/**
 * Reserve the addresses of decisions whose rows do not exist yet, before
 * their pack is transferred and before their rows are inserted.
 *
 * There is no row to fence against redaction: a decision nothing has stored
 * cannot have been redacted, and once its row commits the reservation is
 * gone in the same commit (`claimStagedCaseLawCorpusUploadsTx`). A decision
 * whose row turns out to exist after all is left unreserved here, so it takes
 * the path that fences an existing row. So is one another writer holds a
 * reservation for, or whose address is denied or being removed: the caller writes it
 * the way it would have without this stage.
 */
export type StagedCorpusReservations =
  | { type: "none" }
  | {
      type: "reserved";
      intents: Map<
        SafeId<"caseLawDecision">,
        SafeId<"caseLawCorpusUploadIntent">
      >;
      /** None of them lapses sooner (`corpusUploadLeaseEndsMs`); the transfer ends before (`CORPUS_UPLOAD_TRANSFER_MARGIN_MS`). */
      leaseEndsMs: number;
    };

export const reserveNewCaseLawCorpusUploadIntents = async ({
  reservations,
  scopedDb,
}: ReserveCaseLawCorpusUploadIntentsOptions): Promise<StagedCorpusReservations> => {
  if (reservations.length === 0) {
    return { type: "none" };
  }
  const byDecision = new Map(
    reservations.map((reservation) => [reservation.decisionId, reservation]),
  );
  const decisionIds = [...byDecision.keys()].toSorted((left, right) =>
    left < right ? -1 : 1,
  );
  // Under its addresses first: a cleanup deleting them commits before this
  // looks, and its liveness check then sees this reservation or nothing to
  // delete. Then under the graph exclusive: every row insert runs admitted
  // to the graph, so none is in flight while the rows are read below, and a
  // decision is never reserved beside its row. The read takes no row lock:
  // a decision that has a row is not reserved, so there is nothing to hold,
  // and the graph is never held waiting on a row.
  return await runExclusiveCitationGraphTransactionAfter(
    scopedDb,
    lockReservationAddresses(reservations),
    async (tx) => {
      const stored = new Set(
        (
          await tx
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(inArray(caseLawDecisions.id, decisionIds))
            // SAFETY: at most one row per id asked for, one pack's decisions.
            .limit(decisionIds.length)
        ).map(({ id }) => id),
      );
      const held = await readHeldReservationsTx(tx, reservations);
      const denied = await readDeniedReservationsTx(tx, reservations);
      const fresh = decisionIds.filter(
        (decisionId) =>
          !stored.has(decisionId) &&
          !held.has(decisionId) &&
          !denied.has(decisionId),
      );
      if (fresh.length === 0) {
        return { type: "none" } as const;
      }
      const leaseEndsMs = corpusUploadLeaseEndsMs();
      // audit: skip — background corpus storage bookkeeping; public case-law data, not user actions
      const inserted = await tx
        .insert(caseLawCorpusUploadIntents)
        .values(
          fresh.map((decisionId) =>
            intentValues(
              byDecision.get(decisionId) ?? panic("Reservation lost"),
              createSafeId<"caseLawCorpusUploadIntent">(),
              null,
            ),
          ),
        )
        .onConflictDoNothing()
        .returning({
          id: caseLawCorpusUploadIntents.id,
          decisionId: caseLawCorpusUploadIntents.decisionId,
        });
      return inserted.length === 0
        ? ({ type: "none" } as const)
        : ({
            type: "reserved",
            intents: new Map(
              inserted.map(({ id, decisionId }) => [decisionId, id] as const),
            ),
            leaseEndsMs,
          } as const);
    },
  );
};

/** One staged reservation a row insert claims. */
export type StagedCorpusUploadClaim = {
  decisionId: SafeId<"caseLawDecision">;
  intentId: SafeId<"caseLawCorpusUploadIntent">;
  written: WriteCorpusResult;
};

/**
 * Take staged reservations for the row writes that commit them: each intent
 * must still be active and name exactly its claim's addresses. Locked here,
 * so the cleanup worker (which claims with `SKIP LOCKED`) cannot reclaim a
 * pack between this check and the commit that deletes the intent and records
 * the pack references. Left out of the answer: a reservation that lapsed to
 * cleanup, or one at an address readers have come to refuse, whose row the
 * caller then writes the way it would have without the stage, or not at all.
 */
export const claimStagedCaseLawCorpusUploadsTx = async (
  tx: Transaction,
  claims: readonly StagedCorpusUploadClaim[],
): Promise<ReadonlySet<SafeId<"caseLawCorpusUploadIntent">>> => {
  // A refusal needs the decision's row lock. The caller holds it, or inserts
  // a row that does not exist yet, so nothing is refused from here to commit.
  const denied = await readDeniedReservationsTx(tx, claims);
  return await lockActiveCaseLawCorpusUploadIntents({
    tx,
    intents: caseLawCorpusUploadIntents,
    claims: claims
      .filter(({ decisionId }) => !denied.has(decisionId))
      .map(({ decisionId, intentId, written }) => ({
        decisionId,
        intentId,
        keys: written,
      })),
  });
};

/**
 * Finish claimed staged reservations in the transaction that inserted their
 * rows: the rows now point at the payloads (and raw envelope), so the pack
 * references of every member kind take over from the reservations in the
 * same commit.
 */
export const settleClaimedCaseLawCorpusUploadsTx = async (
  tx: Transaction,
  claims: readonly StagedCorpusUploadClaim[],
): Promise<void> => {
  if (claims.length === 0) {
    return;
  }
  confirmPayloadReferenced(
    await recordCorpusPackRefsTx(
      tx,
      claims.map(({ decisionId }) => decisionId),
    ),
  );
  // audit: skip — background corpus storage bookkeeping; public case-law data, not user actions
  const removed = await tx
    .delete(caseLawCorpusUploadIntents)
    .where(
      and(
        inArray(
          caseLawCorpusUploadIntents.id,
          claims.map(({ intentId }) => intentId),
        ),
        eq(
          caseLawCorpusUploadIntents.status,
          CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
        ),
      ),
    )
    .returning({ id: caseLawCorpusUploadIntents.id });
  if (removed.length !== claims.length) {
    panic("Claimed corpus upload intent disappeared before its row committed");
  }
};

/**
 * Hand these active reservations to cleanup, in the caller's transaction:
 * a batch's whose transfer failed, or claimed staged ones whose rows were not
 * inserted. Their packs may have landed and nothing will point at these
 * decisions' shares. Cleanup waits for the lease, as for any transfer that
 * may still land.
 */
export const releaseCaseLawCorpusUploadIntentsTx = async (
  tx: Transaction,
  intentIds: readonly SafeId<"caseLawCorpusUploadIntent">[],
): Promise<void> => {
  if (intentIds.length === 0) {
    return;
  }
  const active = await lockCaseLawCorpusUploadIntentRows({
    tx,
    intents: caseLawCorpusUploadIntents,
    atMost: intentIds.length,
    where: and(
      inArray(caseLawCorpusUploadIntents.id, [...intentIds]),
      eq(
        caseLawCorpusUploadIntents.status,
        CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
      ),
    ),
  });
  const write = replayWrite(caseLawCorpusUploadIntents, RELEASE_AT_LEASE_END);
  // audit: skip — background corpus storage bookkeeping; public case-law data, not user actions
  await tx
    .update(caseLawCorpusUploadIntents)
    .set(write.set)
    .where(and(write.setWhere, inArray(caseLawCorpusUploadIntents.id, active)));
};

/**
 * The decision row's live pointer for each pack member kind. A new member
 * kind does not typecheck until it names the column that keeps it alive.
 * `parsed_source_raw_s3_key` is parse provenance, not a live pointer.
 */
export const PACK_MEMBER_POINTER = {
  text: caseLawDecisions.textS3Key,
  sections: caseLawDecisions.normalizedS3Key,
  ast: caseLawDecisions.astS3Key,
  raw: caseLawDecisions.sourceRawS3Key,
} as const satisfies Record<PackMemberKind, PgColumn>;

/** PostgreSQL 18 UPDATE ... RETURNING compares the rows under the writer's lock. */
const packPointersMovedSql = sql<boolean>`(${sql.join(
  Object.values(PACK_MEMBER_POINTER).map(
    (column) =>
      sql`old.${sql.identifier(column.name)} IS DISTINCT FROM new.${sql.identifier(column.name)}`,
  ),
  sql` OR `,
)})`;

export const packPointerChange = {
  id: caseLawDecisions.id,
  packPointersMoved: packPointersMovedSql,
};

export const movedPackDecisionIds = (
  rows: readonly {
    id: SafeId<"caseLawDecision">;
    packPointersMoved: boolean;
  }[],
) =>
  rows.flatMap(({ id, packPointersMoved }) => (packPointersMoved ? [id] : []));

type RefusedPackReference = {
  decisionId: SafeId<"caseLawDecision">;
  kind: PackMemberKind;
};

export type RecordCorpusPackRefsResult =
  | { type: "recorded" }
  /** These rows name members readers refuse, and got no reference for them. */
  | { type: "refused"; refused: readonly RefusedPackReference[] };

/**
 * The rows just pointed at a stored copy all reach it. The copy was asked
 * about under the same locks, so a refused payload member here is a write that
 * skipped the question, and its transaction must not commit.
 */
const confirmPayloadReferenced = (result: RecordCorpusPackRefsResult): void => {
  const refused =
    result.type === "refused"
      ? result.refused.filter(({ kind }) => kind !== "raw")
      : [];
  if (refused.length > 0) {
    panic(
      `A settled payload names refused pack members: ${refused
        .map(({ decisionId, kind }) => `${decisionId} ${kind}`)
        .join(", ")}`,
    );
  }
};

/**
 * Record which pack each of these decisions' rows now addresses, every
 * member kind, from the pointers the rows hold in this transaction. Call it
 * in the transaction that writes those pointers, after the write. Two reads,
 * one delete and one insert for any number of decisions.
 *
 * A redacted row and a tombstoned location make no reference: a denied
 * address never gets one back (`writeCorpusTombstonesTx`), and the delete
 * drops one that is still there. A row that names such a location is in the
 * answer and in the log.
 *
 * Delete-then-insert rather than an upsert: a repoint may move a decision
 * from a pack to standalone objects, and the reference that stops being true
 * has to go with it or it would pin a pack nothing reaches any more.
 */
export const recordCorpusPackRefsTx = async (
  tx: Transaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<RecordCorpusPackRefsResult> => {
  if (decisionIds.length === 0) {
    return { type: "recorded" };
  }
  const rows = await tx
    .select({ decisionId: caseLawDecisions.id, ...PACK_MEMBER_POINTER })
    .from(caseLawDecisions)
    .where(
      and(
        inArray(caseLawDecisions.id, [...decisionIds]),
        isNull(caseLawDecisions.redactedAt),
      ),
    );
  const packed = rows.flatMap((row) =>
    PACK_MEMBER_KINDS.flatMap((kind) => {
      const storedKey = row[kind];
      if (storedKey === null) {
        return [];
      }
      const location = parseCorpusLocation(storedKey);
      return location.type === "packed"
        ? [
            {
              decisionId: row.decisionId,
              kind,
              packKey: location.packKey,
              location: storedKey,
            },
          ]
        : [];
    }),
  );
  const denied =
    packed.length === 0
      ? new Set<string>()
      : await selectCorpusTombstones(
          tx,
          packed.map(({ location }) => location),
        );
  const refs = packed.filter(({ location }) => !denied.has(location));
  await tx.delete(caseLawCorpusPackRefs).where(
    and(
      inArray(caseLawCorpusPackRefs.decisionId, [...decisionIds]),
      refs.length === 0
        ? undefined
        : sql`(${caseLawCorpusPackRefs.decisionId}, ${caseLawCorpusPackRefs.kind}) NOT IN (${sql.join(
            refs.map(({ decisionId, kind }) => sql`(${decisionId}, ${kind})`),
            sql`, `,
          )})`,
    ),
  );
  if (refs.length > 0) {
    await tx
      .insert(caseLawCorpusPackRefs)
      .values(refs)
      .onConflictDoUpdate({
        target: [caseLawCorpusPackRefs.decisionId, caseLawCorpusPackRefs.kind],
        ...replayWrite(caseLawCorpusPackRefs, {
          packKey: sql`excluded.pack_key`,
          location: sql`excluded.location`,
        }),
      });
  }
  const refused = packed.flatMap(({ decisionId, kind, location }) =>
    denied.has(location) ? [{ decisionId, kind }] : [],
  );
  if (refused.length === 0) {
    return { type: "recorded" };
  }
  for (const { decisionId, kind } of refused) {
    logger.warn("case_law.corpus.pack_reference_refused", { decisionId, kind });
  }
  return { type: "refused", refused };
};

type CaseLawCorpusUploadApplyResult =
  { type: "applied" } | { type: "superseded" };

/**
 * `TTx` is what the caller's runner opens: a caller that writes resolution
 * inputs opens a graph-admitted transaction, so the gate is taken before the
 * projection lock and the decision row this settlement locks.
 */
type SettleReservedCaseLawCorpusUploadOptions<
  TTx extends Transaction = Transaction,
> = {
  /**
   * Row CAS for the settled state. `written` is null when the batch
   * concluded the payload carries no document, in which case the CAS
   * settles the mirror with null pointers instead of addresses.
   */
  apply: (args: {
    projectionLock: ActiveCorpusProjectionSourceLock | null;
    tx: TTx;
    written: WriteCorpusResult | null;
  }) => Promise<CaseLawCorpusUploadApplyResult>;
  decisionId: SafeId<"caseLawDecision">;
  intentId: SafeId<"caseLawCorpusUploadIntent">;
  preflight: (tx: TTx) => Promise<boolean>;
  scopedDb: ScopedDb<TTx>;
  signal?: AbortSignal;
  /** The durable addresses this settlement records, or null for none. */
  written: WriteCorpusResult | null;
};

export type SettleReservedCaseLawCorpusUploadResult =
  | CaseLawCorpusUploadApplyResult
  | { type: "redacted-or-missing" }
  | { type: "intent-reclaimed" }
  /**
   * Readers came to refuse the stored copy while it was transferred. The row
   * keeps its own payload, and its next write stores it at other addresses.
   */
  | { type: "refused" };

/**
 * Hand this reservation to cleanup, due at once: its transfer is over. The
 * caller holds the reservation's lock and has found it active.
 */
const retireReservationTx = async (
  tx: Transaction,
  intentId: SafeId<"caseLawCorpusUploadIntent">,
): Promise<void> => {
  const write = replayWrite(caseLawCorpusUploadIntents, {
    status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
    nextCleanupAt: corpusUploadNow(),
  });
  // audit: skip — background corpus storage bookkeeping; public case-law data, not user actions
  await tx
    .update(caseLawCorpusUploadIntents)
    .set(write.set)
    .where(and(write.setWhere, eq(caseLawCorpusUploadIntents.id, intentId)));
};

/**
 * Point a decision's row at payloads that are already durable.
 *
 * The transaction fences the row the way redaction does, so a redaction
 * cannot win between the final tombstone check and this repoint. What it no
 * longer holds is the transfer: the batch wrote its pack before reaching
 * here, under a reservation that owns the addresses if this settlement never
 * happens. The active intent disappears in the same commit as the pointers.
 */
export const settleReservedCaseLawCorpusUpload = async <
  TTx extends Transaction = Transaction,
>({
  apply,
  decisionId,
  intentId,
  preflight,
  scopedDb,
  signal,
  written,
}: SettleReservedCaseLawCorpusUploadOptions<TTx>): Promise<SettleReservedCaseLawCorpusUploadResult> =>
  await scopedDb(async (tx) => {
    signal?.throwIfAborted();
    const sourceLock = await Result.tryPromise({
      try: async () =>
        await lockActiveCorpusProjectionSourceTx(tx, {
          family: "case_law",
          entityId: decisionId,
        }),
      catch: (cause) => cause,
    });
    if (Result.isError(sourceLock)) {
      if (
        sourceLock.error instanceof CorpusIndexProjectionSubjectMissingError
      ) {
        return { type: "redacted-or-missing" };
      }
      throw sourceLock.error;
    }
    await lockCaseLawDecisionRows({ tx, decisionIds: [decisionId] });
    const decision = (
      await tx
        .select({ redactedAt: caseLawDecisions.redactedAt })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId))
        .limit(1)
    ).at(0);
    if (!decision || decision.redactedAt !== null) {
      const write = replayWrite(caseLawCorpusUploadIntents, {
        status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
        nextCleanupAt: corpusUploadNow(),
      });
      await tx
        .update(caseLawCorpusUploadIntents)
        .set(write.set)
        .where(
          and(
            write.setWhere,
            and(
              eq(caseLawCorpusUploadIntents.id, intentId),
              eq(
                caseLawCorpusUploadIntents.status,
                CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
              ),
            ),
          ),
        );
      return { type: "redacted-or-missing" };
    }

    const active = await lockCaseLawCorpusUploadIntentRows({
      tx,
      intents: caseLawCorpusUploadIntents,
      where: and(
        eq(caseLawCorpusUploadIntents.id, intentId),
        eq(caseLawCorpusUploadIntents.decisionId, decisionId),
        eq(
          caseLawCorpusUploadIntents.status,
          CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
        ),
      ),
      atMost: 1,
    });
    if (active.length === 0) {
      return { type: "intent-reclaimed" };
    }

    if (!(await preflight(tx))) {
      await retireReservationTx(tx, intentId);
      return { type: "superseded" };
    }

    if (
      written !== null &&
      (await readCorpusCopyServiceTx(tx, written, { type: "uploaded" }))
        .type === "refused"
    ) {
      await retireReservationTx(tx, intentId);
      return { type: "refused" };
    }

    const outcome = await apply({
      projectionLock: sourceLock.value,
      tx,
      written,
    });
    if (outcome.type === "superseded") {
      await retireReservationTx(tx, intentId);
      return outcome;
    }

    confirmPayloadReferenced(await recordCorpusPackRefsTx(tx, [decisionId]));

    const removed = (
      await tx
        .delete(caseLawCorpusUploadIntents)
        .where(
          and(
            eq(caseLawCorpusUploadIntents.id, intentId),
            eq(
              caseLawCorpusUploadIntents.status,
              CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
            ),
          ),
        )
        .returning({ id: caseLawCorpusUploadIntents.id })
    ).at(0);
    if (!removed) {
      return panic("Corpus upload intent disappeared before settlement");
    }
    return outcome;
  });

export type CancelledCaseLawCorpusUploadIntent = CorpusUploadKeys & {
  id: SafeId<"caseLawCorpusUploadIntent">;
};

/**
 * Release the active reservations of these decisions; must run in the
 * transaction that holds their decision rows `FOR UPDATE`. It retains
 * the exact keys until an immediate delete or the durable sweeper confirms
 * deletion, so a late or abandoned PUT remains owned by erasure: the sweeper
 * confirms only once the cancelled transfer can no longer land.
 *
 * `stagedOnly`: release only a staged reservation, one whose decision has no
 * committed row, as a new row's insert does before it inserts. A
 * reservation beside an existing row is that row's own upload, and taking
 * it would hold a reservation an erasure of the row waits for.
 */
export const cancelCaseLawCorpusUploadIntents = async ({
  decisionIds,
  tx,
  stagedOnly,
}: {
  decisionIds: readonly SafeId<"caseLawDecision">[];
  tx: Transaction;
  stagedOnly?: true;
}): Promise<CancelledCaseLawCorpusUploadIntent[]> => {
  if (decisionIds.length === 0) {
    return [];
  }
  const active = and(
    inArray(caseLawCorpusUploadIntents.decisionId, [...decisionIds]),
    eq(
      caseLawCorpusUploadIntents.status,
      CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
    ),
    stagedOnly === true
      ? notExists(
          tx
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              eq(caseLawDecisions.id, caseLawCorpusUploadIntents.decisionId),
            ),
        )
      : undefined,
  );
  // One decision has at most one active reservation: nothing to order.
  const released =
    decisionIds.length === 1
      ? active
      : inArray(
          caseLawCorpusUploadIntents.id,
          await lockCaseLawCorpusUploadIntentRows({
            tx,
            intents: caseLawCorpusUploadIntents,
            atMost: decisionIds.length,
            where: active,
          }),
        );
  const write = replayWrite(caseLawCorpusUploadIntents, RELEASE_AT_LEASE_END);
  return await tx
    .update(caseLawCorpusUploadIntents)
    .set(write.set)
    .where(and(write.setWhere, released))
    .returning({
      id: caseLawCorpusUploadIntents.id,
      textKey: caseLawCorpusUploadIntents.textS3Key,
      sectionsKey: caseLawCorpusUploadIntents.normalizedS3Key,
      astKey: caseLawCorpusUploadIntents.astS3Key,
    });
};

/**
 * Mark the reservations of a failed batch for durable cleanup. One statement
 * for the batch: a pack that landed without its rows leaves every one of its
 * contributing decisions in the same state. A failed or abandoned transfer
 * may still land, so cleanup waits for the lease.
 */
export const enqueueCaseLawCorpusUploadIntentCleanups = async ({
  intentIds,
  scopedDb,
}: {
  intentIds: readonly SafeId<"caseLawCorpusUploadIntent">[];
  scopedDb: ScopedDb;
}): Promise<void> => {
  if (intentIds.length === 0) {
    return;
  }
  await scopedDb(async (tx) => {
    await releaseCaseLawCorpusUploadIntentsTx(tx, intentIds);
  });
};

/**
 * Remove cancelled intents only after their exact-key deletes succeeded. The
 * caller passes the intents whose objects are gone, so an intent whose delete
 * failed keeps its row and stays a retry target. So does one whose transfer
 * may still land (`RELEASE_AT_LEASE_END`): cleanup deletes its keys again once
 * nothing can write them.
 */
export const completeCaseLawCorpusUploadIntentCleanups = async ({
  intentIds,
  scopedDb,
}: {
  intentIds: readonly SafeId<"caseLawCorpusUploadIntent">[];
  scopedDb: ScopedDb;
}): Promise<void> => {
  if (intentIds.length === 0) {
    return;
  }
  await scopedDb(async (tx) => {
    const done = await lockCaseLawCorpusUploadIntentRows({
      tx,
      intents: caseLawCorpusUploadIntents,
      atMost: intentIds.length,
      where: and(
        inArray(caseLawCorpusUploadIntents.id, [...intentIds]),
        eq(
          caseLawCorpusUploadIntents.status,
          CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
        ),
        corpusUploadTimeHasCome(caseLawCorpusUploadIntents.nextCleanupAt),
      ),
    });
    await tx
      .delete(caseLawCorpusUploadIntents)
      .where(inArray(caseLawCorpusUploadIntents.id, done));
  });
};

/**
 * Make cleanup own keys a decision row already stored, due at once: nothing
 * is writing them, they are the row's own.
 */
export const enqueueStoredCaseLawCorpusKeyCleanupsTx = async ({
  tx,
  stored,
}: {
  tx: Transaction;
  stored: readonly (CorpusUploadKeys & {
    decisionId: SafeId<"caseLawDecision">;
  })[];
}): Promise<void> => {
  if (stored.length === 0) {
    return;
  }
  // audit: skip — storage bookkeeping inside the caller's audited redaction
  // repair: it records keys for cleanup to delete, nothing user-visible.
  await tx.insert(caseLawCorpusUploadIntents).values(
    stored.map(({ decisionId, textKey, sectionsKey, astKey }) => ({
      decisionId,
      textS3Key: textKey,
      normalizedS3Key: sectionsKey,
      astS3Key: astKey,
      status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
      leaseExpiresAt: corpusUploadNow(),
      nextCleanupAt: corpusUploadNow(),
    })),
  );
};

/**
 * Give up the stored copies a withdrawn decision stops naming in this
 * transaction, which holds its row lock: the cleanup takes over the whole
 * objects and packed members are denied. Once the row has let go of them,
 * nothing else says that they are still to be removed. A copy still being
 * stored for the row goes with them, as when a withdrawal or an erasure
 * empties it: its reservation is cancelled and its members are denied.
 */
export const giveUpWithdrawnCorpusCopyTx = async (
  tx: Transaction,
  {
    decisionId,
    addresses,
  }: {
    decisionId: SafeId<"caseLawDecision">;
    addresses: readonly (string | null)[];
  },
): Promise<void> => {
  const cancelled = await cancelCaseLawCorpusUploadIntents({
    decisionIds: [decisionId],
    tx,
  });
  const [first, second, third] = addresses.filter(
    (address): address is string =>
      address !== null && parseCorpusLocation(address).type === "object",
  );
  if (first !== undefined) {
    // A reservation names three keys; the cleanup counts a repeated one once.
    await enqueueStoredCaseLawCorpusKeyCleanupsTx({
      tx,
      stored: [
        {
          decisionId,
          textKey: first,
          sectionsKey: second ?? first,
          astKey: third ?? first,
        },
      ],
    });
  }
  await writeCaseLawWithdrawalTombstonesTx(tx, {
    decisionId,
    addresses: [
      ...addresses,
      ...cancelled.flatMap(({ textKey, sectionsKey, astKey }) => [
        textKey,
        sectionsKey,
        astKey,
      ]),
    ],
  });
};

/** `corpusKeys` puts the document's id before the hash and the file name. */
const STANDALONE_DOCUMENT_ID =
  /^legal-corpus\/documents\/[^/]+\/(?<documentId>[^/]+)\//u;

/** Publisher originals are not here: a pack holding one is never deleted. */
type DocumentMemberKind = Exclude<PackMemberKind, "raw">;

/** Columns of one table that name corpus objects, and how each is asked. */
type CorpusObjectUse = {
  columns: Readonly<Record<string, PgColumn>>;
  /** Which of the table's rows keep what they name; undefined for every row. */
  while: SQL | undefined;
  names:
    /** A whole pack, by its key. */
    | { type: "pack" }
    /**
     * Where a document is stored: a standalone object, whose key holds the id
     * in `documentId`, or a member of a pack. `packs` says what answers for
     * the pack: these pointers, or a group that names its key.
     */
    | {
        type: "document";
        documentId: PgColumn;
        packs: "by-pointer" | "by-pack-key";
      };
};

const UPLOAD_STILL_ACTIVE = eq(
  caseLawCorpusUploadIntents.status,
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
);

/**
 * Every column that keeps the corpus object it names in use. Both questions
 * asked before a delete are built from this list alone, so a group added here
 * is asked. `corpus-address-holds.db.test.ts` holds what they ask against the
 * live schema: a new column that can name an object fails there until it is
 * here or has a reason not to be.
 */
export const CORPUS_OBJECT_USE_COLUMNS: readonly CorpusObjectUse[] = [
  {
    columns: {
      text: legislationDocuments.textS3Key,
      sections: legislationDocuments.normalizedS3Key,
      ast: legislationDocuments.astS3Key,
    } satisfies Record<DocumentMemberKind, PgColumn>,
    while: undefined,
    names: {
      type: "document",
      documentId: legislationDocuments.id,
      packs: "by-pointer",
    },
  },
  {
    columns: {
      text: caseLawDecisions.textS3Key,
      sections: caseLawDecisions.normalizedS3Key,
      ast: caseLawDecisions.astS3Key,
    } satisfies Record<DocumentMemberKind, PgColumn>,
    while: isNull(caseLawDecisions.redactedAt),
    names: {
      type: "document",
      documentId: caseLawDecisions.id,
      // By its pack references.
      packs: "by-pack-key",
    },
  },
  {
    columns: {
      text: caseLawCorpusUploadIntents.textS3Key,
      sections: caseLawCorpusUploadIntents.normalizedS3Key,
      ast: caseLawCorpusUploadIntents.astS3Key,
    } satisfies Record<DocumentMemberKind, PgColumn>,
    while: UPLOAD_STILL_ACTIVE,
    names: {
      type: "document",
      documentId: caseLawCorpusUploadIntents.decisionId,
      packs: "by-pack-key",
    },
  },
  {
    columns: {
      text: caseLawRereadItems.priorTextS3Key,
      sections: caseLawRereadItems.priorNormalizedS3Key,
      ast: caseLawRereadItems.priorAstS3Key,
    } satisfies Record<DocumentMemberKind, PgColumn>,
    while: isNotNull(caseLawRereadItems.priorSnapshot),
    names: {
      type: "document",
      documentId: caseLawRereadItems.decisionId,
      packs: "by-pointer",
    },
  },
  {
    columns: { pack: caseLawCorpusUploadIntents.packKey },
    while: UPLOAD_STILL_ACTIVE,
    names: { type: "pack" },
  },
  {
    columns: { pack: caseLawCorpusPackRefs.packKey },
    while: undefined,
    names: { type: "pack" },
  },
];

/** What a group's column says of a pack, or null where another group says it. */
const packNamedBy = (
  { names }: CorpusObjectUse,
  column: PgColumn,
): SQL<string | null> | null => {
  switch (names.type) {
    case "pack":
      return sql<string | null>`${column}`;
    case "document":
      return names.packs === "by-pointer" ? packKeyOfPointerSql(column) : null;
    default:
      names satisfies never;
      return panic(`Unhandled corpus object use: ${String(names)}`);
  }
};

/**
 * The packs among these that anything still reaches into, by indexed equality
 * lookups. They are one statement, so one snapshot: a settle commits its pack
 * reference and drops its reservation together, and two statements could each
 * miss the side the other did not see yet. The caller holds the packs'
 * address locks.
 */
const referencedPackKeysTx = async (
  tx: Transaction,
  packKeys: readonly string[],
): Promise<ReadonlySet<string>> => {
  if (packKeys.length === 0) {
    return new Set();
  }
  const [first, second, ...others] = CORPUS_OBJECT_USE_COLUMNS.flatMap((use) =>
    Object.values(use.columns).flatMap((column) => {
      const pack = packNamedBy(use, column);
      return pack === null
        ? []
        : [
            tx
              // Never null here: the filter names the pack.
              .select({ packKey: sql<string>`${pack}`.as("pack_key") })
              .from(getColumnTable<PgTable>(column))
              .where(and(inArray(pack, [...packKeys]), use.while)),
          ];
    }),
  );
  if (first === undefined || second === undefined) {
    return panic("No column says which packs are in use");
  }
  let merged = unionAll(first, second);
  for (const query of others) {
    merged = unionAll(first, query);
  }
  const rows = await merged;
  return new Set(rows.map(({ packKey }) => packKey));
};

/**
 * Whether anything relies on this object: for a pack, a decision's or a
 * statute's pointer into it or an upload that may still settle; for a
 * standalone object, the statute that names it, the decision that names it and
 * is not redacted, or such an upload. The caller holds the address lock. A
 * statute is only ever pointed at an object under that lock; a decision's row
 * lock keeps a settlement out until it commits.
 */
export const isCorpusObjectInUseTx = async (
  tx: Transaction,
  address: string,
): Promise<boolean> => {
  if (address.startsWith(CORPUS_PACK_PREFIX)) {
    return (await referencedPackKeysTx(tx, [address])).has(address);
  }
  const documentId =
    STANDALONE_DOCUMENT_ID.exec(address)?.groups?.["documentId"];
  if (documentId === undefined) {
    return false;
  }
  const decisionIds = (
    await tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, sql`${documentId}::uuid`))
  ).map(({ id }) => id);
  await lockCaseLawDecisionRows({ tx, decisionIds });
  return (await referencedDocumentKeysTx(tx, [documentId], [address])).has(
    address,
  );
};

/** Read every document owner in one snapshot under the address and row locks.
 * Limit by document id for the indexed lookup, then by the claimed addresses.
 */
const referencedDocumentKeysTx = async (
  tx: Transaction,
  documentIds: readonly string[],
  keys: readonly string[],
): Promise<ReadonlySet<string>> => {
  if (keys.length === 0) {
    return new Set();
  }
  const [first, second, ...others] = CORPUS_OBJECT_USE_COLUMNS.flatMap(
    ({ columns, names, while: keeps }) => {
      const pointers = Object.values(columns);
      const pointer = pointers.at(0);
      if (names.type === "pack" || pointer === undefined) {
        return [];
      }
      return [
        tx
          .select({
            key: sql<
              string | null
            >`unnest(ARRAY[${sql.join(pointers, sql`, `)}])`.as("object_key"),
          })
          .from(getColumnTable<PgTable>(pointer))
          .where(
            and(
              inArray(names.documentId, [...documentIds]),
              anyOf(pointers.map((column) => inArray(column, [...keys]))),
              keeps,
            ),
          ),
      ];
    },
  );
  if (first === undefined || second === undefined) {
    return panic("No column says which objects are in use");
  }
  let merged = unionAll(first, second);
  for (const query of others) {
    merged = unionAll(first, query);
  }
  const rows = await merged;
  return new Set(rows.flatMap(({ key }) => (key === null ? [] : [key])));
};

/** All callers take the address locks and then the decisions' locks first. */
export const referencedCorpusAddressesTx = async (
  tx: Transaction,
  {
    decisionIds,
    addresses,
  }: {
    decisionIds: readonly SafeId<"caseLawDecision">[];
    addresses: readonly string[];
  },
): Promise<ReadonlySet<string>> => {
  const packed = await referencedPackKeysTx(
    tx,
    addresses.filter((key) => key.startsWith(CORPUS_PACK_PREFIX)),
  );
  const standalone = await referencedDocumentKeysTx(
    tx,
    decisionIds,
    addresses.filter((key) => !key.startsWith(CORPUS_PACK_PREFIX)),
  );
  return new Set([...packed, ...standalone]);
};

type ReconcileCaseLawCorpusUploadIntentsOptions = {
  limit: number;
  scopedDb: ScopedDb;
  signal: AbortSignal;
};

export type ReconcileCaseLawCorpusUploadIntentsResult = {
  claimed: number;
  cleaned: number;
};

/**
 * Bounded durable cleanup worker. Expired active leases become cleanup work;
 * locking candidates with SKIP LOCKED makes scheduler replicas converge
 * without duplicate ownership.
 */
export const reconcileCaseLawCorpusUploadIntents = async ({
  limit,
  scopedDb,
  signal,
}: ReconcileCaseLawCorpusUploadIntentsOptions): Promise<ReconcileCaseLawCorpusUploadIntentsResult> => {
  if (!Number.isInteger(limit) || limit < 1) {
    return panic("Corpus upload cleanup limit must be a positive integer");
  }
  signal.throwIfAborted();
  const claimed = await scopedDb(async (tx) => {
    const rows = await claimCaseLawCorpusUploadIntentCleanups({
      tx,
      intents: caseLawCorpusUploadIntents,
      limit,
    });

    if (rows.length > 0) {
      const write = replayWrite(caseLawCorpusUploadIntents, {
        status: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
        cleanupAttemptCount: sql`${caseLawCorpusUploadIntents.cleanupAttemptCount} + 1`,
        nextCleanupAt: sql`${corpusUploadNow()} + (
            LEAST(
              ${CLEANUP_RETRY_MAX_DELAY_MS},
              ${CLEANUP_RETRY_UNIT_MS} * POWER(
                2,
                LEAST(${caseLawCorpusUploadIntents.cleanupAttemptCount}, 11)
              )
            ) * interval '1 millisecond'
          )`,
      });
      await tx
        .update(caseLawCorpusUploadIntents)
        .set(write.set)
        .where(
          and(
            write.setWhere,
            inArray(
              caseLawCorpusUploadIntents.id,
              rows.map(({ id }) => id),
            ),
          ),
        );
    }
    return rows;
  });

  if (claimed.length === 0) {
    return { claimed: 0, cleaned: 0 };
  }

  const { cleaned, held, unholdable } = await scopedDb(async (tx) => {
    signal.throwIfAborted();
    // The claimed addresses first, locked until the holds below commit: a
    // stage reserving any of them waits, and then finds it held
    // (`CASE_LAW_CORPUS_LOCK_ORDER`).
    await lockCorpusAddressesTx(tx, claimed.flatMap(corpusAddresses));
    const decisionIds = claimed.map(({ decisionId }) => decisionId);
    await lockCaseLawDecisionRows({ tx, decisionIds });
    const referenced = await referencedCorpusAddressesTx(tx, {
      decisionIds,
      addresses: [...new Set(claimed.flatMap(corpusAddresses))],
    });
    // Active reservations also defer releasing the cleanup row itself.
    const activeIntents = await tx
      .select({
        textKey: caseLawCorpusUploadIntents.textS3Key,
        sectionsKey: caseLawCorpusUploadIntents.normalizedS3Key,
        astKey: caseLawCorpusUploadIntents.astS3Key,
      })
      .from(caseLawCorpusUploadIntents)
      .where(
        and(
          inArray(caseLawCorpusUploadIntents.decisionId, decisionIds),
          eq(
            caseLawCorpusUploadIntents.status,
            CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE,
          ),
        ),
      );
    const activeKeys = new Set(
      activeIntents.flatMap(({ astKey, sectionsKey, textKey }) => [
        astKey,
        sectionsKey,
        textKey,
      ]),
    );
    const planned = claimed.flatMap((row) => {
      const plan = planCorpusUploadIntentCleanup(row, {
        currentKeys: referenced,
        activeKeys,
        referencedPackKeys: referenced,
      });
      return plan.type === "release"
        ? [{ id: row.id, addresses: plan.addresses }]
        : [];
    });
    // A key the holds table would refuse fails the whole insert, so its
    // reservation stays on its backoff and the others go on without it.
    const releases = planned.filter(({ addresses }) =>
      addresses.every(isHoldableCorpusAddress),
    );
    const refusedKeys = [
      ...new Set(planned.flatMap(({ addresses }) => addresses)),
    ].filter((address) => !isHoldableCorpusAddress(address));
    if (releases.length === 0) {
      return { cleaned: 0, held: [], unholdable: refusedKeys };
    }
    // The holds take over from the reservations in this commit: whatever
    // happens to the requests below, the removal stays on record.
    const removals = [
      ...new Set(releases.flatMap(({ addresses }) => addresses)),
    ];
    await recordCorpusAddressHoldsTx(tx, removals);
    const owned = await lockCaseLawCorpusUploadIntentRows({
      tx,
      intents: caseLawCorpusUploadIntents,
      atMost: releases.length,
      where: and(
        inArray(
          caseLawCorpusUploadIntents.id,
          releases.map(({ id }) => id),
        ),
        eq(
          caseLawCorpusUploadIntents.status,
          CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP,
        ),
      ),
    });
    const removed = await tx
      .delete(caseLawCorpusUploadIntents)
      .where(inArray(caseLawCorpusUploadIntents.id, owned))
      .returning({ id: caseLawCorpusUploadIntents.id });
    return {
      cleaned: removed.length,
      held: removals,
      unholdable: refusedKeys,
    };
  });

  const deletes = await sendRecordedCorpusDeletes({
    addresses: held,
    scopedDb,
    signal,
  });
  // A run told to stop has not failed on the objects it did not get to: their
  // holds finish the removal.
  const failures = [
    ...deletes.flatMap(({ address, sent }) =>
      Result.isError(sent) && !signal.aborted
        ? [{ address, error: sent.error }]
        : [],
    ),
    ...unholdable.map((address) => ({
      address,
      error: new CorpusObjectNotDeletedError({
        message: `${address} is not the key of a corpus object`,
        address,
      }),
    })),
  ];
  for (const { address, error } of failures) {
    captureError(
      error,
      handlerErrorContext("legalsearch.cleanupResults.released_error", {
        address,
        step: "reconcileCaseLawCorpusUploadIntents.delete",
      }),
    );
  }
  return { claimed: claimed.length, cleaned };
};
