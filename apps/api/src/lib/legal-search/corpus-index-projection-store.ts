import { panic } from "better-result";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";

import { minOf } from "@stll/collections";
import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { nextBackoff } from "@stll/db-load-gate/work-outcome";
import { isUuid } from "@stll/uuid-codec";

import {
  lifecycleCountIs,
  lifecycleIn,
  lifecycleIs,
} from "@/api/db/literal-comparison";
import { anyOf } from "@/api/db/predicates";
import {
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  corpusProjectionAppendGateIsClear,
  corpusProjectionReservationQueue,
  type CorpusProjectionReservationQueueKey,
  lockCorpusProjectionAcceptedRows,
  lockCorpusProjectionIntentsById,
  lockCorpusProjectionOfflineRequest,
  lockCorpusProjectionSettlementStates,
  lockCorpusProjectionStatesNamingStalledCopies,
} from "@/api/lib/db/aggregate-lock/corpus-projection";
import {
  defineScopedTransitions,
  defineTransitions,
  transition as transitionLifecycleRow,
  transitionBatch,
  transitionScopedBatch,
} from "@/api/lib/db/transitions";
import {
  CORPUS_INDEX_ACTIVE_GENERATION_STATUSES,
  type CorpusFamily,
} from "@/api/lib/legal-search/corpus-generation-contract";
import type { CorpusIndexError } from "@/api/lib/legal-search/corpus-index-client";
import { unattestedCorpusIndexIdsTx } from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import {
  type CorpusIndexManifest,
  corpusIndexRevisionRetrieval,
  requireCorpusIndexIdForManifest,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CORPUS_INDEX_APPEND_CANCEL_REASON,
  CORPUS_INDEX_INTENT_TRANSITIONS,
  CORPUS_INDEX_OFFLINE_REQUEST_MAX_REVISIONS,
  CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL,
  type CorpusIndexAppendFault,
  type CorpusIndexIntentStatus,
  type CorpusIndexProjectionAppendRequestCap,
  corpusIndexProjectionAppendRequestCapOf,
  type CorpusIndexProjectionFailureKind,
  corpusIndexProjectionHalvedAppendRequestCap,
  requireCorpusIndexProjectionAppendRequestCap,
} from "@/api/lib/legal-search/corpus-index-projection-contract";
import {
  lockActiveCorpusProjectionManifestForMutation,
  lockRegisteredCorpusProjectionManifestForMutation,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  CORPUS_PROJECTION_APPEND_MAX_REVISIONS,
  CORPUS_PROJECTION_APPEND_START_MARGIN_MS,
  CORPUS_PROJECTION_DELETE_MAX_REVISIONS,
  type CorpusProjectionPresenceCensus,
  type CorpusProjectionPresenceProof,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import {
  CORPUS_PROJECTION_PUBLICATION_UNOBSERVED,
  type CorpusProjectionPublication,
  type CorpusProjectionPublishedThrough,
} from "@/api/lib/legal-search/corpus-index-projection-publication";
import {
  CORPUS_PROJECTION_OFFLINE_START_WINDOW_MS,
  corpusProjectionAcceptedAppendCleanupFence,
  corpusProjectionAppendPublishBarrier,
  corpusProjectionOfflineIndexerEndedAt,
  corpusProjectionOfflineRequestLeaseFloor,
  corpusProjectionReplacedCopyCleanupNotBefore,
  corpusProjectionUnknownAppendCensusWindowMs,
  corpusProjectionUnknownAppendCleanupNotBefore,
  corpusProjectionUnrecordedAppendCleanupFence,
  corpusProjectionWithdrawalIsSafe,
} from "@/api/lib/legal-search/corpus-index-projection-publish-fence";
import {
  lockCorpusIndexProjectionMutationsTx,
  lockCorpusIndexProjectionWriterTx,
} from "@/api/lib/legal-search/corpus-index-projection-revision";
import {
  CORPUS_PROJECTION_GENERATION_SCOPE,
  type CorpusProjectionAppendScopedWorkOptions,
  entityIdsForCorpusProjectionWorkScope,
  indexIdForCorpusProjectionWorkScope,
} from "@/api/lib/legal-search/corpus-index-projection-scope";
import {
  corpusIndexProjectionAppendIsReachableBesideNamedCopy,
  corpusIndexProjectionAppendIsUnblocked,
  corpusIndexProjectionNeedsWork,
  corpusIndexProjectionProducesAppend,
} from "@/api/lib/legal-search/corpus-index-projection-sql";
import {
  moveCorpusProjectionStatesWorkTx,
  readPostgresClock,
} from "@/api/lib/legal-search/corpus-index-projection-state-work";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

export const CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE =
  CORPUS_PROJECTION_APPEND_MAX_REVISIONS;
export const CORPUS_PROJECTION_LEASE_MIN_MS = 5000;
export const CORPUS_PROJECTION_LEASE_MAX_MS = 15 * 60_000;

type ProjectionIntentId = SafeId<"corpusIndexProjectionIntent">;

export type CorpusProjectionIntentLease = {
  intentId: ProjectionIntentId;
  family: CorpusFamily;
  generation: string;
  entityId: string;
  epoch: bigint;
  fingerprint: string;
  indexId: string;
  leaseToken: string;
  leaseExpiresAt: Date;
  /**
   * The entity's request cap when it was reserved
   * (`CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAPS`). Only an append of the
   * entity in flight lowers it, and the lease holds the entity's appends
   * back, so the cap cannot shrink while the lease is held.
   */
  appendRequestCap: CorpusIndexProjectionAppendRequestCap;
};

type ReserveCorpusProjectionIntentsOptions<Family extends CorpusFamily> =
  CorpusProjectionAppendScopedWorkOptions<Family> & {
    generation: string;
    limit: number;
    leaseMs: number;
    /** Deterministic database-test clock; production expiry uses PostgreSQL. */
    testNow?: Date;
    newIntentId?: () => ProjectionIntentId;
    newLeaseToken?: () => string;
  };

const validateBatchSize = (limit: number): number => {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE
  ) {
    return panic(
      `Corpus projection store batch size must be an integer from 1 to ${CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE}`,
    );
  }
  return limit;
};

const validateLeaseMs = (leaseMs: number): number => {
  if (
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < CORPUS_PROJECTION_LEASE_MIN_MS ||
    leaseMs > CORPUS_PROJECTION_LEASE_MAX_MS
  ) {
    return panic(
      `Corpus projection lease must be an integer from ${CORPUS_PROJECTION_LEASE_MIN_MS} to ${CORPUS_PROJECTION_LEASE_MAX_MS} milliseconds`,
    );
  }
  return leaseMs;
};

const corpusProjectionStateLockOrder = () => [
  asc(corpusIndexProjectionStates.entityId),
];

/**
 * Reserve exact append attempts only once no earlier revision of the entity
 * holds the append back (`CORPUS_INDEX_INTENT_APPEND_GATE`): every one is
 * terminal, or, in a generation whose hits carry their revision, is being
 * deleted exactly or is the copy the state names. There a replacement is
 * appended beside the named copy, which readers keep being given until the
 * replacement's proof names it and sends the old copy to cleanup in the same
 * transaction. In a `query_only` generation the named revision holds the
 * append, so a replacement waits, served at its current revision. The
 * operator controls how often and how broadly this bounded primitive runs.
 */
export const reserveCorpusProjectionIntentsTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  options: ReserveCorpusProjectionIntentsOptions<Family>,
): Promise<CorpusProjectionIntentLease[]> =>
  (
    await reserveFromQueueTx(tx, options, {
      after: null,
      fullRequestsOnly: false,
      skipEntityIds: [],
    })
  ).leases;

type ReserveCorpusProjectionRoutePageOptions<Family extends CorpusFamily> =
  Omit<ReserveCorpusProjectionIntentsOptions<Family>, "scope"> & {
    indexId: string;
    /** The previous page's `cursor`, or null to walk from the queue's head. */
    after: CorpusProjectionReservationQueueKey | null;
    /** Entities the walker will not take this time; they keep their place. */
    skipEntityIds: readonly string[];
  };

export type CorpusProjectionRoutePage = {
  type: "page";
  leases: CorpusProjectionIntentLease[];
  /**
   * The last queue position this page read, whether or not it reserved it;
   * the next page starts after it. Null only when the walk has read nothing
   * yet. A page that read nothing returns the cursor it was given.
   */
  cursor: CorpusProjectionReservationQueueKey | null;
  /** The page read fewer candidates than its limit: the walk is at its end. */
  exhausted: boolean;
};

/**
 * One page of a walk over one route's reservation queue, for a producer that
 * reserves many pages in a row. The reservation is the per-row path's own
 * (same queue, same per-entity claim, same leases); the page only starts
 * after the previous page's last position, so reserved and unproven entities
 * at the head of the queue are not read again on every page. Correctness
 * still rests on the claim, not the cursor: a state whose position moves
 * behind the cursor is left to the per-row path, which owns completeness.
 * Only entities at the full request cap are taken; one a failed shared append
 * capped stays with the per-row path, which bisects its requests.
 */
export const reserveCorpusProjectionRoutePageTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  {
    indexId,
    after,
    skipEntityIds,
    ...options
  }: ReserveCorpusProjectionRoutePageOptions<Family>,
): Promise<CorpusProjectionRoutePage | { type: "generation_not_building" }> => {
  // The queue admits a serving generation too; a route build reserves only
  // while its generation is still building. The status is read under the
  // projection mutation fence the reservation itself holds: a promotion takes
  // that fence exclusively, so it either committed before this read or waits
  // for the reservation to commit.
  await lockCorpusIndexProjectionWriterTx(tx);
  const [generationRow] = await tx
    .select({ status: corpusIndexGenerations.status })
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, options.family),
        eq(corpusIndexGenerations.generation, options.generation),
      ),
    )
    .limit(1);
  if (generationRow?.status !== "building") {
    return { type: "generation_not_building" };
  }
  return await reserveFromQueueTx(
    tx,
    { ...options, scope: { type: "route", indexId } },
    { after, fullRequestsOnly: true, skipEntityIds },
  );
};

const reserveFromQueueTx = async <Family extends CorpusFamily>(
  tx: Transaction,
  {
    family,
    generation,
    limit: requestedLimit,
    leaseMs: requestedLeaseMs,
    scope = CORPUS_PROJECTION_GENERATION_SCOPE,
    testNow,
    newIntentId = () => createSafeId<"corpusIndexProjectionIntent">(),
    newLeaseToken = () => Bun.randomUUIDv7(),
  }: ReserveCorpusProjectionIntentsOptions<Family>,
  {
    after,
    fullRequestsOnly,
    skipEntityIds,
  }: {
    after: CorpusProjectionReservationQueueKey | null;
    fullRequestsOnly: boolean;
    skipEntityIds: readonly string[];
  },
): Promise<CorpusProjectionRoutePage> => {
  // audit: skip - reservation bookkeeping on the derived public corpus projection
  const limit = validateBatchSize(requestedLimit);
  const leaseMs = validateLeaseMs(requestedLeaseMs);
  const scopedEntityIds = entityIdsForCorpusProjectionWorkScope(scope);
  const manifest = await lockActiveCorpusProjectionManifestForMutation(
    tx,
    family,
    generation,
  );
  const scopedIndexId = indexIdForCorpusProjectionWorkScope(scope, manifest);
  const excludedIndexIds = await unattestedCorpusIndexIdsTx(tx, manifest);
  if (scopedIndexId !== null && excludedIndexIds.includes(scopedIndexId)) {
    return { type: "page", leases: [], cursor: after, exhausted: true };
  }
  const eligibilityAt = testNow ?? (await readPostgresClock(tx));
  const candidates = await corpusProjectionReservationQueue(tx, {
    family,
    generation,
    revisionRetrieval: corpusIndexRevisionRetrieval(manifest),
    limit,
    eligibilityAt,
    scopedEntityIds,
    scopedIndexId,
    excludedIndexIds,
    after,
    fullRequestsOnly,
    skipEntityIds,
  });

  const last = candidates.at(-1);
  const cursor =
    last === undefined
      ? after
      : { runnableAt: last.runnableAt, entityId: last.entityId };
  const exhausted = candidates.length < limit;
  if (candidates.length === 0) {
    return { type: "page", leases: [], cursor, exhausted };
  }
  const leaseExpiresAt =
    testNow === undefined
      ? (
          await tx
            .select({
              value: sql<Date>`clock_timestamp() + ${leaseMs} * INTERVAL '1 millisecond'`,
            })
            .from(sql`(SELECT 1) AS projection_clock`)
        ).at(0)?.value
      : new Date(testNow.getTime() + leaseMs);
  if (leaseExpiresAt === undefined) {
    return panic("PostgreSQL did not return the projection lease expiry");
  }
  const reservations = candidates.map((candidate) => {
    if (candidate.fingerprint === null || candidate.indexId === null) {
      return panic(
        `Upsert projection state is missing its fingerprint or index: ${family}/${generation}/${candidate.entityId}`,
      );
    }
    return {
      intentId: newIntentId(),
      family,
      generation,
      entityId: candidate.entityId,
      epoch: candidate.epoch,
      fingerprint: candidate.fingerprint,
      indexId: candidate.indexId,
      leaseToken: newLeaseToken(),
      appendRequestCap: requireCorpusIndexProjectionAppendRequestCap(
        candidate.appendRequestCap,
      ),
    } satisfies Omit<CorpusProjectionIntentLease, "leaseExpiresAt">;
  });
  const inserted = await tx
    .insert(corpusIndexProjectionIntents)
    .values(
      reservations.map(
        (reservation) =>
          ({
            id: reservation.intentId,
            family: reservation.family,
            generation: reservation.generation,
            entityId: reservation.entityId,
            epoch: reservation.epoch,
            fingerprint: reservation.fingerprint,
            indexId: reservation.indexId,
            status: "reserved",
            leaseToken: reservation.leaseToken,
            leaseExpiresAt,
          }) satisfies typeof corpusIndexProjectionIntents.$inferInsert,
      ),
    )
    .onConflictDoNothing({
      target: [
        corpusIndexProjectionIntents.family,
        corpusIndexProjectionIntents.generation,
        corpusIndexProjectionIntents.entityId,
        corpusIndexProjectionIntents.epoch,
      ],
      where: corpusIndexProjectionProducesAppend(
        corpusIndexProjectionIntents.status,
      ),
    })
    .returning({
      id: corpusIndexProjectionIntents.id,
      leaseExpiresAt: corpusIndexProjectionIntents.leaseExpiresAt,
    });
  const expiryByIntentId = new Map(
    inserted.map(({ id, leaseExpiresAt: insertedExpiry }) => {
      if (insertedExpiry === null) {
        return panic(`Reserved projection intent has no lease expiry: ${id}`);
      }
      return [id, insertedExpiry] as const;
    }),
  );
  const leases: CorpusProjectionIntentLease[] = [];
  for (const reservation of reservations) {
    const insertedExpiry = expiryByIntentId.get(reservation.intentId);
    if (insertedExpiry === undefined) {
      continue;
    }
    leases.push({
      intentId: reservation.intentId,
      family: reservation.family,
      generation: reservation.generation,
      entityId: reservation.entityId,
      epoch: reservation.epoch,
      fingerprint: reservation.fingerprint,
      indexId: reservation.indexId,
      leaseToken: reservation.leaseToken,
      leaseExpiresAt: insertedExpiry,
      appendRequestCap: reservation.appendRequestCap,
    });
  }
  return { type: "page", leases, cursor, exhausted };
};

type ReadCorpusProjectionRouteBacklogOptions = {
  family: CorpusFamily;
  generation: string;
  indexId: string;
};

const ROUTE_PEEK_LIMIT = 1;
const ROUTE_PEEK_PREFIX_LIMIT = ROUTE_PEEK_LIMIT * 32;

/**
 * Read the oldest reservable instant in epoch milliseconds and measure a
 * bounded prefix through that head in the same statement snapshot. Capped
 * counts are lower bounds. The reservation queue owns eligibility and order.
 * The peek takes no locks, so a later reservation can observe a different head.
 */
export const readCorpusProjectionRouteBacklogTx = async (
  tx: Transaction,
  { family, generation, indexId }: ReadCorpusProjectionRouteBacklogOptions,
) => {
  const manifest = requireCorpusIndexManifest(family, generation);
  const scopedIndexId = requireCorpusIndexIdForManifest(manifest, indexId);
  const eligibilityAt = await readPostgresClock(tx);
  const excludedIndexIds = await unattestedCorpusIndexIdsTx(tx, manifest);
  if (excludedIndexIds.some((excluded) => excluded === scopedIndexId)) {
    return {
      runnableSinceMs: null,
      statistics: {
        indexId,
        dueExamined: 0,
        intentGateRejected: 0,
        exactMs: 0,
        capped: false,
      },
    };
  }

  const revisionRetrieval = corpusIndexRevisionRetrieval(manifest);
  const head = corpusProjectionReservationQueue(tx, {
    family,
    generation,
    revisionRetrieval,
    limit: ROUTE_PEEK_LIMIT,
    eligibilityAt,
    scopedEntityIds: null,
    scopedIndexId,
    excludedIndexIds,
    lock: "peek",
  });

  const state = corpusIndexProjectionStates;
  const registered = corpusIndexGenerations;
  const runnableAt = sql<Date>`coalesce(${state.retryNotBefore}, ${state.updatedAt})`;
  const reaches =
    revisionRetrieval.type === "stored"
      ? corpusIndexProjectionAppendIsReachableBesideNamedCopy(state)
      : corpusIndexProjectionAppendIsUnblocked(state);
  // Every due candidate reaching the gate before the exact head was rejected.
  // The counted prefix needs only state reads, even when the head is beyond it.
  const measured = sql`
    WITH started AS MATERIALIZED (
      SELECT clock_timestamp() AS started_at
    ), timed_head AS MATERIALIZED (
      SELECT h.runnable_at, h.runnable_at_ms, h.entity_id,
             (1000 * extract(epoch FROM clock_timestamp() - started.started_at))::float8 AS exact_ms
      FROM started
      LEFT JOIN LATERAL (
        SELECT h.runnable_at, h.runnable_at_ms, h.entity_id
        FROM (${head}) AS h(runnable_at, runnable_at_ms, entity_id)
        WHERE started.started_at IS NOT NULL
        OFFSET 0
      ) h ON true
    )
    SELECT t.runnable_at_ms, t.exact_ms, prefix.due_examined,
           prefix.intent_gate_rejected, prefix.due_examined = ${ROUTE_PEEK_PREFIX_LIMIT} AS capped
    FROM timed_head t
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS due_examined,
             (count(*) FILTER (
               WHERE due.gate_candidate AND due.entity_id IS DISTINCT FROM t.entity_id
             ))::int AS intent_gate_rejected
      FROM (
        SELECT ${state.entityId} AS entity_id,
               (${lifecycleIs(state.desiredAction, "upsert")} AND ${reaches}) AS gate_candidate
        FROM ${state}
        INNER JOIN ${registered} ON ${and(eq(state.family, registered.family), eq(state.generation, registered.generation))}
        WHERE ${and(
          eq(state.family, family),
          eq(state.generation, generation),
          eq(state.desiredIndexId, scopedIndexId),
          inArray(registered.status, CORPUS_INDEX_ACTIVE_GENERATION_STATUSES),
          lte(runnableAt, eligibilityAt),
          corpusIndexProjectionNeedsWork(state),
        )}
          AND (${runnableAt}, ${state.entityId})
              <= (coalesce(t.runnable_at::timestamptz, 'infinity'::timestamptz),
                  coalesce(t.entity_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid))
        ORDER BY ${runnableAt}, ${state.entityId}
        LIMIT ${ROUTE_PEEK_PREFIX_LIMIT}
      ) due
    ) prefix
  `;
  const [sample] = await tx
    .select({
      runnableSinceMs: sql<number | null>`peek.runnable_at_ms`,
      exactMs: sql<number>`peek.exact_ms`,
      dueExamined: sql<number>`peek.due_examined`,
      intentGateRejected: sql<number>`peek.intent_gate_rejected`,
      capped: sql<boolean>`peek.capped`,
    })
    .from(sql`(${measured}) AS peek`);
  const { runnableSinceMs, exactMs, ...counts } =
    sample ?? panic("Projection peek did not return a sample");
  return {
    runnableSinceMs,
    statistics: { indexId, exactMs: Math.max(0, exactMs), ...counts },
  };
};

/**
 * Which half of the start predicate rejected this reserved revision. Both
 * cancel paths read it off the row instead of naming a reason at the call
 * site, so the two causes cannot be filed under one message again.
 * PostgreSQL evaluates a SET expression against the pre-update row, so the
 * lease read here is still the one the start attempt tested.
 *
 * The parameter is a settled `Date`, never a SQL expression: the caller must
 * have read one clock for the start attempt and this cancellation, or the two
 * statements would compare the same lease against two different instants.
 */
const appendCancelReason = (
  transitionAt: Date,
  unattestedIndexIds: readonly string[],
): SQL<string> =>
  sql<string>`CASE
    WHEN ${corpusIndexProjectionIntents.leaseExpiresAt} IS NULL
      OR ${corpusIndexProjectionIntents.leaseExpiresAt} <= ${transitionAt}::timestamptz
    THEN ${CORPUS_INDEX_APPEND_CANCEL_REASON.leaseExpired}
    ${
      unattestedIndexIds.length === 0
        ? sql``
        : sql`WHEN ${inArray(corpusIndexProjectionIntents.indexId, [...unattestedIndexIds])}
    THEN ${CORPUS_INDEX_APPEND_CANCEL_REASON.groupNotAttested}`
    }
    ELSE ${CORPUS_INDEX_APPEND_CANCEL_REASON.desiredStateChanged}
  END`;

/**
 * The append-start half of the attestation gate. Reservation already skips an
 * unattested group, but its attestation can be withdrawn between reservation
 * and start, so the start rechecks it after the generation fence and before
 * the state and intent locks. The attested rows stay share-locked until the
 * start commits, so a concurrent withdrawal waits for it; a withdrawal after
 * that commit meets a request already started, which settles like any other.
 * A revision refused here is cancelled, not failed: its desired state still
 * needs work and is reserved again once the group is attested.
 */
const unattestedAtAppendStart = async (
  tx: Transaction,
  manifest: CorpusIndexManifest,
): Promise<string[]> =>
  await unattestedCorpusIndexIdsTx(tx, manifest, { lock: "share" });

const attestedAtAppendStart = (unattestedIndexIds: readonly string[]) =>
  unattestedIndexIds.length === 0
    ? undefined
    : notInArray(corpusIndexProjectionIntents.indexId, [...unattestedIndexIds]);

type StartCorpusProjectionAppendOptions = {
  intentId: ProjectionIntentId;
  leaseToken: string;
  testNow?: Date;
};

export const startCorpusProjectionAppendTx = async (
  tx: Transaction,
  { intentId, leaseToken, testNow }: StartCorpusProjectionAppendOptions,
): Promise<CorpusProjectionAppendStart["status"]> => {
  const identities = await tx
    .select({
      family: corpusIndexProjectionIntents.family,
      generation: corpusIndexProjectionIntents.generation,
      entityId: corpusIndexProjectionIntents.entityId,
    })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.id, intentId),
        lifecycleIs(corpusIndexProjectionIntents.status, "reserved"),
        eq(corpusIndexProjectionIntents.leaseToken, leaseToken),
      ),
    )
    .limit(1);
  const identity = identities.at(0);
  if (identity === undefined) {
    return "lease_lost";
  }
  const manifest = await lockActiveCorpusProjectionManifestForMutation(
    tx,
    identity.family,
    identity.generation,
  );
  const unattestedIndexIds = await unattestedAtAppendStart(tx, manifest);
  await tx
    .select({ entityId: corpusIndexProjectionStates.entityId })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, identity.family),
        eq(corpusIndexProjectionStates.generation, identity.generation),
        eq(corpusIndexProjectionStates.entityId, identity.entityId),
      ),
    )
    .limit(1)
    .for("update");
  const lockedIntents = await tx
    .select({ id: corpusIndexProjectionIntents.id })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.id, intentId),
        lifecycleIs(corpusIndexProjectionIntents.status, "reserved"),
        eq(corpusIndexProjectionIntents.leaseToken, leaseToken),
      ),
    )
    .limit(1)
    .for("update");
  if (lockedIntents.length === 0) {
    return "lease_lost";
  }
  // One clock for the start attempt and the cancellation that reads why it
  // failed. `clock_timestamp()` is volatile, so leaving it in the statements
  // would let a lease that was live when the start was rejected read as
  // expired a moment later and take the blame from the desired state.
  const transitionAt = testNow ?? (await readPostgresClock(tx));
  const leaseFloor = new Date(
    transitionAt.getTime() + CORPUS_PROJECTION_APPEND_START_MARGIN_MS,
  );
  const rows = await tx
    .update(corpusIndexProjectionIntents)
    .set({
      status: "append_started",
      appendStartedAt: transitionAt,
      appendRequestRevisionCount: 1,
      updatedAt: transitionAt,
    })
    .where(
      and(
        eq(corpusIndexProjectionIntents.id, intentId),
        lifecycleIs(corpusIndexProjectionIntents.status, "reserved"),
        eq(corpusIndexProjectionIntents.leaseToken, leaseToken),
        sql`${corpusIndexProjectionIntents.leaseExpiresAt} >= ${leaseFloor}::timestamptz`,
        attestedAtAppendStart(unattestedIndexIds),
        sql`EXISTS (
          SELECT 1
          FROM ${corpusIndexProjectionStates} state
          WHERE state.family = ${corpusIndexProjectionIntents.family}
            AND state.generation = ${corpusIndexProjectionIntents.generation}
            AND state.entity_id = ${corpusIndexProjectionIntents.entityId}
            AND state.desired_action = 'upsert'
            AND state.desired_epoch = ${corpusIndexProjectionIntents.epoch}
            AND state.desired_fingerprint = ${corpusIndexProjectionIntents.fingerprint}
            AND state.desired_index_id = ${corpusIndexProjectionIntents.indexId}
        )`,
      ),
    )
    .returning({ id: corpusIndexProjectionIntents.id });
  if (rows.length === 1) {
    return "started";
  }
  const cancelled = await tx
    .update(corpusIndexProjectionIntents)
    .set({
      status: "cancelled",
      leaseToken: null,
      leaseExpiresAt: null,
      cancelledAt: transitionAt,
      lastError: appendCancelReason(transitionAt, unattestedIndexIds),
      updatedAt: transitionAt,
    })
    .where(
      and(
        eq(corpusIndexProjectionIntents.id, intentId),
        lifecycleIs(corpusIndexProjectionIntents.status, "reserved"),
        eq(corpusIndexProjectionIntents.leaseToken, leaseToken),
        // A live lease too short for the request stays reserved for the
        // caller to hand back, as in a batch start.
        or(
          sql`${corpusIndexProjectionIntents.leaseExpiresAt} >= ${leaseFloor}::timestamptz`,
          sql`${corpusIndexProjectionIntents.leaseExpiresAt} <= ${transitionAt}::timestamptz`,
        ),
      ),
    )
    .returning(CANCELLED_AT_START);
  if (cancelled.length === 1) {
    await backOffExpiredStartsTx(tx, {
      scope: identity,
      cancelled,
      transitionAt,
    });
    return "stale_cancelled";
  }
  // The intent is locked and still reserved under this token (checked
  // above), so a lease neither started nor cancelled is live and short.
  return "lease_ends_before_run";
};

export const EXPIRED_LEASE_HAND_BACK: CorpusProjectionCancelDisposition = {
  type: "handed_back",
  reason: "lease_expired",
  message: CORPUS_INDEX_APPEND_CANCEL_REASON.leaseExpired,
};

/**
 * Back off the states of the revisions an append start cancelled because
 * their lease ran out: the run took the work and never started it, so the
 * next reservation turn would take it again at once. Their states are
 * already locked by the start.
 */
/** What an append start reads back from each revision it cancels. */
const CANCELLED_AT_START = {
  id: corpusIndexProjectionIntents.id,
  entityId: corpusIndexProjectionIntents.entityId,
  epoch: corpusIndexProjectionIntents.epoch,
  fingerprint: corpusIndexProjectionIntents.fingerprint,
  indexId: corpusIndexProjectionIntents.indexId,
  lastError: corpusIndexProjectionIntents.lastError,
};

const backOffExpiredStartsTx = async (
  tx: Transaction,
  {
    scope: { family, generation },
    cancelled,
    transitionAt,
  }: {
    scope: { family: CorpusFamily; generation: string };
    cancelled: readonly {
      entityId: string;
      epoch: bigint;
      fingerprint: string;
      indexId: string;
      lastError: string | null;
    }[];
    transitionAt: Date;
  },
) => {
  const expired = cancelled.filter(
    ({ lastError }) =>
      lastError === CORPUS_INDEX_APPEND_CANCEL_REASON.leaseExpired,
  );
  if (expired.length === 0) {
    return;
  }
  const states = await lockCorpusProjectionSettlementStates(tx, {
    family,
    generation,
    entityIds: [...new Set(expired.map(({ entityId }) => entityId))],
  });
  await backOffUnprogressedCorpusProjectionStatesTx(tx, {
    family,
    generation,
    states,
    cancelled: expired,
    disposition: EXPIRED_LEASE_HAND_BACK,
    transitionAt,
  });
};

type CorpusProjectionAppendStartDecided = {
  intentId: ProjectionIntentId;
  status: "started" | "stale_cancelled" | "lease_lost";
};

/**
 * What an ingest start did with one lease. `lease_ends_before_run`: the lease
 * is live but shorter than the generation's start margin
 * (`CORPUS_PROJECTION_APPEND_START_MARGIN_MS`), so the revision stays reserved for
 * the caller to hand back; it only gets shorter, so the caller starts nothing
 * more under it.
 */
export type CorpusProjectionAppendStart =
  | CorpusProjectionAppendStartDecided
  | { intentId: ProjectionIntentId; status: "lease_ends_before_run" };

type StartCorpusProjectionAppendBatchOptions = {
  leases: readonly CorpusProjectionIntentLease[];
  testNow?: Date | undefined;
};

/**
 * How the started revisions travel. An ingest request is its own
 * transaction. An offline request is one indexer file, started in one or
 * more transactions that all carry its identity and its planned total, with
 * the documents the file holds for each revision.
 */
type CorpusProjectionAppendStartDelivery =
  | { type: "ingest_api" }
  | {
      type: "offline_indexer";
      expectedDocumentCounts: ReadonlyMap<ProjectionIntentId, number>;
      request: CorpusProjectionOfflineRequest;
      /** The request's first start, when an earlier transaction made one. */
      requestStartedAt: Date | null;
    };

/** A lease an offline transaction left reserved, and why. */
type CorpusProjectionOfflineNotStarted = {
  intentId: ProjectionIntentId;
  status: "not_started";
  /**
   * - `start_window_closed`: the request's first start is past the start
   *   window (`CORPUS_PROJECTION_OFFLINE_START_WINDOW_MS`).
   * - `lease_ends_before_run`: the lease would expire before the request's
   *   kill deadline plus the record margin
   *   (`corpusProjectionOfflineRequestLeaseFloor`).
   */
  reason: "start_window_closed" | "lease_ends_before_run";
};

export type CorpusProjectionOfflineStart =
  CorpusProjectionAppendStartDecided | CorpusProjectionOfflineNotStarted;

type AppendStartTransaction = {
  /** The request's first start after this transaction, or null for none. */
  requestStartedAt: Date | null;
  outcomes: CorpusProjectionOfflineStart[];
};

/**
 * Fence one physical append request and give every included revision one DB
 * timestamp after all state locks are held. Recovery can therefore anchor its
 * unknown-outcome barrier to the actual request boundary, not to an earlier
 * per-revision lock wait.
 *
 * A request may carry no more revisions than the smallest request cap among
 * them, and starts only revisions whose lease still covers the generation's
 * start margin; a shorter live lease is left reserved
 * (`lease_ends_before_run`).
 */
export const startCorpusProjectionAppendBatchTx = async (
  tx: Transaction,
  { leases, testNow }: StartCorpusProjectionAppendBatchOptions,
): Promise<CorpusProjectionAppendStart[]> => {
  if (leases.some(({ appendRequestCap }) => leases.length > appendRequestCap)) {
    return panic(
      "An ingest request carries more revisions than one of their request caps",
    );
  }
  return (
    await startAppendBatchTx(tx, {
      leases,
      delivery: { type: "ingest_api" },
      testNow,
    })
  ).outcomes.map((outcome): CorpusProjectionAppendStart => {
    if (outcome.status !== "not_started") {
      return outcome;
    }
    return outcome.reason === "lease_ends_before_run"
      ? { intentId: outcome.intentId, status: "lease_ends_before_run" }
      : panic(`An ingest request left ${outcome.intentId} unstarted`);
  });
};

type OfflineCorpusProjectionAppendLease = {
  lease: CorpusProjectionIntentLease;
  /** Documents the indexer's file holds for this revision. */
  expectedDocumentCount: number;
};

/** One offline request: one indexer file over revisions of one index. */
export type CorpusProjectionOfflineRequest = {
  /** A fresh UUID for this request, never reused, carried by each revision. */
  requestId: string;
  /** The revisions the file will hold if every transaction starts them all. */
  plannedRevisionCount: number;
};

type StartCorpusProjectionOfflineRequestChunkOptions = {
  request: CorpusProjectionOfflineRequest;
  /**
   * The next leases of the request, at most one transaction's worth
   * (`CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE`), none started before.
   */
  leases: readonly OfflineCorpusProjectionAppendLease[];
  testNow?: Date | undefined;
};

/**
 * Start the next leases of one offline request, in one short transaction. A
 * request of up to `CORPUS_INDEX_OFFLINE_REQUEST_MAX_REVISIONS` revisions is
 * started in as many such transactions as it needs, one after another; each
 * is the size an ingest request's start is, so no transaction holds more row
 * locks, parameters or guard work than one ingest start does. All of them run
 * before the file exists, so every document the indexer can write belongs to
 * a started row, and the file holds exactly the revisions that started.
 *
 * - The request's run is killed by the kill deadline of `requestStartedAt`,
 *   its first start, which is safe for every revision of it.
 * - A transaction later than the start window after that first start starts
 *   nothing; a lease that would expire before the kill deadline plus the
 *   record margin is not started. Both stay reserved for the caller to hand
 *   back (`cancelCorpusProjectionReservationTx`).
 * - A request larger than any of its revisions' caps is refused, against the
 *   planned total, whichever transaction carries the revision.
 * - A crash between transactions leaves the started part of the request and
 *   the rest reserved: the run, if any, holds only the started part, and the
 *   number delivered together is read from the started rows, never from the
 *   planned total (`readCorpusProjectionOfflineRequestCapsTx`).
 */
export const startCorpusProjectionOfflineRequestChunkTx = async (
  tx: Transaction,
  {
    request: given,
    leases,
    testNow,
  }: StartCorpusProjectionOfflineRequestChunkOptions,
): Promise<AppendStartTransaction> => {
  // One spelling per request: PostgreSQL compares uuids by value, but the
  // request lock hashes the text, so every transaction of a request must
  // pass the same text whatever case its caller wrote.
  const request = { ...given, requestId: given.requestId.toLowerCase() };
  const first = leases.at(0)?.lease;
  if (
    first === undefined ||
    !isUuid(request.requestId) ||
    !Number.isSafeInteger(request.plannedRevisionCount) ||
    request.plannedRevisionCount < leases.length ||
    request.plannedRevisionCount > CORPUS_INDEX_OFFLINE_REQUEST_MAX_REVISIONS ||
    leases.some(({ lease }) => lease.indexId !== first.indexId)
  ) {
    return panic("Corpus projection offline request is invalid");
  }
  if (
    leases.some(
      ({ expectedDocumentCount }) =>
        !Number.isSafeInteger(expectedDocumentCount) ||
        expectedDocumentCount < 1,
    )
  ) {
    return panic("Projection append document count must be a positive integer");
  }
  // Start transactions of one request run one at a time, so the count of
  // what earlier ones started is final while this one starts more.
  await lockCorpusProjectionOfflineRequest(tx, request.requestId);
  const caps = await readCorpusProjectionOfflineRequestCapsTx(
    tx,
    leases.map(({ lease }) => lease),
  );
  if (
    leases.some(
      ({ lease }) =>
        request.plannedRevisionCount > (caps.get(lease.intentId) ?? 0),
    )
  ) {
    return panic(
      "An offline request holds a revision past its request cap; read the caps first",
    );
  }
  const started = await readOfflineRequestTx(tx, request, first);
  if (started.count + leases.length > request.plannedRevisionCount) {
    return panic("An offline request starts more revisions than it planned");
  }
  return await startAppendBatchTx(tx, {
    leases: leases.map(({ lease }) => lease),
    delivery: {
      type: "offline_indexer",
      expectedDocumentCounts: new Map(
        leases.map(({ lease, expectedDocumentCount }) => [
          lease.intentId,
          expectedDocumentCount,
        ]),
      ),
      request,
      requestStartedAt: started.firstStartedAt,
    },
    testNow,
  });
};

const instantOf = (raw: Date | string | null): Date | null => {
  if (raw === null) {
    return null;
  }
  const value = raw instanceof Date ? raw : new Date(raw);
  return Number.isFinite(value.getTime())
    ? value
    : panic("PostgreSQL returned an invalid projection start");
};

/**
 * What earlier transactions of one offline request started: how many, and
 * its first start. Every row must belong to the same index and plan.
 */
const readOfflineRequestTx = async (
  tx: Transaction,
  request: CorpusProjectionOfflineRequest,
  lease: CorpusProjectionIntentLease,
): Promise<{ count: number; firstStartedAt: Date | null }> => {
  const intents = corpusIndexProjectionIntents;
  const [row] = await tx
    .select({
      count: sql<number>`count(*)::integer`,
      firstStartedAt: sql<
        Date | string | null
      >`min(${intents.appendStartedAt})`,
      consistent: sql<boolean>`coalesce(bool_and(
        ${intents.family} = ${lease.family}
        AND ${intents.generation} = ${lease.generation}
        AND ${intents.indexId} = ${lease.indexId}
        AND ${intents.appendRequestRevisionCount} = ${request.plannedRevisionCount}
      ), true)`,
    })
    .from(intents)
    .where(eq(intents.appendRequestId, request.requestId));
  if (row === undefined || !row.consistent) {
    return panic("An offline request's revisions disagree on its plan");
  }
  return { count: row.count, firstStartedAt: instantOf(row.firstStartedAt) };
};

/**
 * How many revisions each offline request delivered together: the rows that
 * carry its identity, which are exactly the ones that started, whatever the
 * plan said. A request's transactions all fall inside its start window, which
 * ends long before any of its revisions can be decided, so the count is final
 * by then.
 */
const readOfflineDeliveredCountsTx = async (
  tx: Transaction,
  requestIds: readonly string[],
): Promise<Map<string, number>> => {
  const unique = [...new Set(requestIds)];
  if (unique.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({
      requestId: corpusIndexProjectionIntents.appendRequestId,
      delivered: sql<number>`count(*)::integer`,
    })
    .from(corpusIndexProjectionIntents)
    .where(inArray(corpusIndexProjectionIntents.appendRequestId, unique))
    .groupBy(corpusIndexProjectionIntents.appendRequestId);
  return new Map(
    rows.map(({ requestId, delivered }) => [
      requestId ?? panic("An offline request count lost its identity"),
      delivered,
    ]),
  );
};

/**
 * How many revisions one revision was delivered together with, for a query
 * over the intents table: an ingest request's own count, or for an offline
 * request the rows that carry its identity, which are exactly the ones that
 * started (`readOfflineDeliveredCountsTx`), never its planned total.
 */
export const corpusProjectionDeliveredTogether = () => {
  const intents = corpusIndexProjectionIntents;
  return sql<number | null>`CASE
    WHEN ${intents.appendRequestId} IS NULL
      THEN ${intents.appendRequestRevisionCount}
    ELSE (
      SELECT count(*)::integer
      FROM ${intents} delivered
      WHERE delivered.append_request_id = ${intents.appendRequestId}
    )
  END`;
};

/** The same count for one locked revision. */
const deliveredTogetherTx = async (
  tx: Transaction,
  intent: Pick<
    typeof corpusIndexProjectionIntents.$inferSelect,
    "id" | "appendRequestId" | "appendRequestRevisionCount"
  >,
): Promise<number | null> =>
  intent.appendRequestId === null
    ? intent.appendRequestRevisionCount
    : ((await readOfflineDeliveredCountsTx(tx, [intent.appendRequestId])).get(
        intent.appendRequestId,
      ) ?? panic(`Offline request has no delivered count: ${intent.id}`));

/**
 * The largest offline request a revision may start in, given the fewest
 * revisions delivered together with one of its entity's earlier revisions at
 * the same epoch that was withdrawn, or retired from a request killed at its
 * deadline without ever being applied: half of them, at least one. An offline
 * run that publishes nothing cannot say which revision, if any, was at fault,
 * so a withdrawal from a request of several revisions charges no one and
 * switches no mode; each one halves the request instead. A revision that
 * keeps its run from publishing is alone after at most floor(log2 N)
 * withdrawals from a request of N, where a withdrawal is charged like any
 * isolated document fault and blocks the entity at the attempt limit: at
 * most floor(log2 N) + 5 deliveries, 18 for a request of 8192. A killed run
 * of many entities, or one that failed on what its file held, leaves each of
 * them in requests of half the size, still batched; a refused, undelivered or
 * crashed one says nothing about its documents and halves nothing.
 */
const corpusProjectionOfflineRequestCap = (
  fewestDeliveredWithdrawn: number | null,
): number =>
  fewestDeliveredWithdrawn === null
    ? CORPUS_INDEX_OFFLINE_REQUEST_MAX_REVISIONS
    : Math.max(1, Math.floor(fewestDeliveredWithdrawn / 2));

/**
 * Each lease's request cap (`corpusProjectionOfflineRequestCap`), from the
 * withdrawn revisions of its entity at its epoch whose delivery could have
 * failed on its documents, and those retired from a request killed at its
 * deadline, and the number each one's request actually delivered. Those
 * rows are history, so the cap survives
 * any crash, and while the lease is held no other revision of its entity can
 * enter them: a revision enters them only from an append in flight, and one
 * in flight holds the reservation back (`CORPUS_INDEX_INTENT_APPEND_GATE`),
 * so the cap cannot shrink.
 */
export const readCorpusProjectionOfflineRequestCapsTx = async (
  tx: Transaction,
  leases: readonly CorpusProjectionIntentLease[],
): Promise<Map<ProjectionIntentId, number>> => {
  const first = leases.at(0);
  if (first === undefined) {
    return new Map();
  }
  if (
    leases.some(
      ({ family, generation }) =>
        family !== first.family || generation !== first.generation,
    )
  ) {
    return panic("Offline request caps are read for one generation");
  }
  const withdrawn = await tx
    .select({
      entityId: corpusIndexProjectionIntents.entityId,
      epoch: corpusIndexProjectionIntents.epoch,
      requestId: corpusIndexProjectionIntents.appendRequestId,
    })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.family, first.family),
        eq(corpusIndexProjectionIntents.generation, first.generation),
        inArray(corpusIndexProjectionIntents.entityId, [
          ...new Set(leases.map(({ entityId }) => entityId)),
        ]),
        or(
          // A withdrawal whose delivery said nothing about its documents (a
          // refusal, a crash, a failure outside the indexer) halves nothing.
          and(
            lifecycleIs(corpusIndexProjectionIntents.status, "withdrawn"),
            inArray(corpusIndexProjectionIntents.appendFault, [
              "documents",
              "killed",
            ]),
          ),
          // A revision retired from a request killed at its deadline (part
          // of it published, part not) is no less suspect than one withdrawn
          // from it: it halves too. One retired from a request its indexer
          // ran to a verdict left its entity in single requests instead.
          and(
            eq(corpusIndexProjectionIntents.appendFault, "killed"),
            // Retired, never applied: an applied revision a later exact
            // repair cleaned up was delivered in full and halves nothing.
            isNull(corpusIndexProjectionIntents.appliedAt),
            lifecycleIn(corpusIndexProjectionIntents.status, [
              "cleanup_pending",
              "cleanup_started",
              "cleanup_committed",
              "cleanup_stalled",
              "settled",
            ]),
          ),
        ),
      ),
    );
  const delivered = await readOfflineDeliveredCountsTx(
    tx,
    withdrawn.map(
      ({ requestId }) =>
        requestId ?? panic("A withdrawn revision has no offline request"),
    ),
  );
  const fewest = (entityId: string, epoch: bigint): number | null => {
    const counts = withdrawn
      .filter((row) => row.entityId === entityId && row.epoch === epoch)
      .map(
        ({ requestId }) =>
          delivered.get(requestId ?? "") ??
          panic("A withdrawn revision's request has no rows"),
      );
    return counts.length === 0 ? null : minOf(counts);
  };
  return new Map(
    leases.map(({ intentId, entityId, epoch }) => [
      intentId,
      corpusProjectionOfflineRequestCap(fewest(entityId, epoch)),
    ]),
  );
};

const startDelivery = (delivery: CorpusProjectionAppendStartDelivery) => {
  switch (delivery.type) {
    case "ingest_api":
      return { appendDelivery: delivery.type };
    case "offline_indexer":
      return {
        appendDelivery: delivery.type,
        appendRequestId: delivery.request.requestId,
        expectedDocumentCount: sqlCaseFragment({
          operand: sql`${corpusIndexProjectionIntents.id}`,
          branches: Array.from(
            delivery.expectedDocumentCounts,
            ([intentId, count]) =>
              sql`WHEN ${intentId}::uuid THEN ${count}::integer`,
          ),
          fallback: sql`${corpusIndexProjectionIntents.expectedDocumentCount}`,
        }),
      };
    default:
      delivery satisfies never;
      return panic(`Unhandled append delivery: ${String(delivery)}`);
  }
};

const startAppendBatchTx = async (
  tx: Transaction,
  {
    leases,
    delivery,
    testNow,
  }: StartCorpusProjectionAppendBatchOptions & {
    delivery: CorpusProjectionAppendStartDelivery;
  },
): Promise<AppendStartTransaction> => {
  // audit: skip - append bookkeeping on the derived public corpus projection
  const first = leases.at(0);
  if (
    first === undefined ||
    leases.length > CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE
  ) {
    return panic("Corpus projection append-start batch is invalid");
  }
  const intentIds = new Set(leases.map(({ intentId }) => intentId));
  const entityIds = new Set(leases.map(({ entityId }) => entityId));
  if (
    intentIds.size !== leases.length ||
    entityIds.size !== leases.length ||
    leases.some(
      ({ family, generation }) =>
        family !== first.family || generation !== first.generation,
    )
  ) {
    return panic(
      "Corpus projection append-start leases must be unique and scoped",
    );
  }
  const manifest = await lockActiveCorpusProjectionManifestForMutation(
    tx,
    first.family,
    first.generation,
  );
  const unattestedIndexIds = await unattestedAtAppendStart(tx, manifest);
  const entityIdList = [...entityIds];
  await tx
    .select({ entityId: corpusIndexProjectionStates.entityId })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, first.family),
        eq(corpusIndexProjectionStates.generation, first.generation),
        inArray(corpusIndexProjectionStates.entityId, entityIdList),
      ),
    )
    .orderBy(() => [...corpusProjectionStateLockOrder()])
    .limit(leases.length)
    .for("update");
  const exactLeases = anyOf(
    leases.map(({ intentId, leaseToken }) =>
      and(
        eq(corpusIndexProjectionIntents.id, intentId),
        eq(corpusIndexProjectionIntents.leaseToken, leaseToken),
      ),
    ),
  );
  if (exactLeases === undefined) {
    return panic("Corpus projection append-start lease predicate is empty");
  }
  await tx
    .select({ id: corpusIndexProjectionIntents.id })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        exactLeases,
        eq(corpusIndexProjectionIntents.family, first.family),
        eq(corpusIndexProjectionIntents.generation, first.generation),
      ),
    )
    .orderBy(asc(corpusIndexProjectionIntents.id))
    .limit(leases.length)
    .for("update");
  const transitionAt = testNow ?? (await readPostgresClock(tx));
  const offline = delivery.type === "offline_indexer" ? delivery : null;
  const requestStartedAt = offline?.requestStartedAt ?? transitionAt;
  if (
    offline !== null &&
    transitionAt.getTime() >
      requestStartedAt.getTime() + CORPUS_PROJECTION_OFFLINE_START_WINDOW_MS
  ) {
    return {
      requestStartedAt: offline.requestStartedAt,
      outcomes: leases.map(({ intentId }) => ({
        intentId,
        status: "not_started",
        reason: "start_window_closed",
      })),
    };
  }
  // A lease must outlast what the request can still do once it starts, or
  // the expired-lease sweep reclaims a request still in flight and its
  // revisions read as unknown: an ingest request's start margin (its whole
  // queued ingest budget, its record and the unknown-outcome margin), an offline
  // request's kill deadline plus the record margin.
  const leaseFloor =
    offline === null
      ? new Date(
          transitionAt.getTime() + CORPUS_PROJECTION_APPEND_START_MARGIN_MS,
        )
      : corpusProjectionOfflineRequestLeaseFloor(requestStartedAt, manifest);
  const coversRun = sql`${corpusIndexProjectionIntents.leaseExpiresAt} >= ${leaseFloor}::timestamptz`;
  const started = await tx
    .update(corpusIndexProjectionIntents)
    .set({
      status: "append_started",
      appendStartedAt: transitionAt,
      appendRequestRevisionCount:
        offline?.request.plannedRevisionCount ?? leases.length,
      ...startDelivery(delivery),
      updatedAt: transitionAt,
    })
    .where(
      and(
        exactLeases,
        eq(corpusIndexProjectionIntents.family, first.family),
        eq(corpusIndexProjectionIntents.generation, first.generation),
        lifecycleIs(corpusIndexProjectionIntents.status, "reserved"),
        sql`${corpusIndexProjectionIntents.leaseExpiresAt} > ${transitionAt}::timestamptz`,
        coversRun,
        attestedAtAppendStart(unattestedIndexIds),
        sql`EXISTS (
          SELECT 1
          FROM ${corpusIndexProjectionStates} state
          WHERE state.family = ${corpusIndexProjectionIntents.family}
            AND state.generation = ${corpusIndexProjectionIntents.generation}
            AND state.entity_id = ${corpusIndexProjectionIntents.entityId}
            AND state.desired_action = 'upsert'
            AND state.desired_epoch = ${corpusIndexProjectionIntents.epoch}
            AND state.desired_fingerprint = ${corpusIndexProjectionIntents.fingerprint}
            AND state.desired_index_id = ${corpusIndexProjectionIntents.indexId}
        )`,
      ),
    )
    .returning({ id: corpusIndexProjectionIntents.id });
  const startedIds = new Set(started.map(({ id }) => id));
  // An ingest request is its transaction, so it counts what started. An
  // offline request keeps its planned total; what it delivered is counted
  // from its rows.
  if (
    offline === null &&
    started.length > 0 &&
    started.length !== leases.length
  ) {
    await tx
      .update(corpusIndexProjectionIntents)
      .set({ appendRequestRevisionCount: started.length })
      .where(
        inArray(
          corpusIndexProjectionIntents.id,
          started.map(({ id }) => id),
        ),
      );
  }
  // A lease too short for the run is left reserved, not cancelled: its
  // entity still wants the revision, and the caller hands it back.
  const cancelled = await tx
    .update(corpusIndexProjectionIntents)
    .set({
      status: "cancelled",
      leaseToken: null,
      leaseExpiresAt: null,
      cancelledAt: transitionAt,
      lastError: appendCancelReason(transitionAt, unattestedIndexIds),
      updatedAt: transitionAt,
    })
    .where(
      and(
        exactLeases,
        eq(corpusIndexProjectionIntents.family, first.family),
        eq(corpusIndexProjectionIntents.generation, first.generation),
        lifecycleIs(corpusIndexProjectionIntents.status, "reserved"),
        or(
          coversRun,
          sql`${corpusIndexProjectionIntents.leaseExpiresAt} <= ${transitionAt}::timestamptz`,
        ),
      ),
    )
    .returning(CANCELLED_AT_START);
  await backOffExpiredStartsTx(tx, { scope: first, cancelled, transitionAt });
  const cancelledIds = new Set(cancelled.map(({ id }) => id));
  const reservedUntil =
    startedIds.size + cancelledIds.size === leases.length
      ? new Map<ProjectionIntentId, Date>()
      : await readLeftReservedLeasesTx(tx, exactLeases, leases.length);
  return {
    requestStartedAt:
      offline === null
        ? null
        : (offline.requestStartedAt ??
          (started.length > 0 ? transitionAt : null)),
    outcomes: leases.map(({ intentId }) =>
      appendStartOutcome(intentId, {
        startedIds,
        cancelledIds,
        reservedUntil,
        leaseFloor,
        transitionAt,
      }),
    ),
  };
};

/**
 * The lease of each named revision a start left reserved, read back rather
 * than judged from the caller's copy of the lease, which need not be the
 * row's: only the row says whether a lease is live but short, or gone.
 */
const readLeftReservedLeasesTx = async (
  tx: Transaction,
  exactLeases: SQL,
  count: number,
): Promise<Map<ProjectionIntentId, Date>> =>
  new Map(
    (
      await tx
        .select({
          id: corpusIndexProjectionIntents.id,
          leaseExpiresAt: corpusIndexProjectionIntents.leaseExpiresAt,
        })
        .from(corpusIndexProjectionIntents)
        .where(
          and(
            exactLeases,
            lifecycleIs(corpusIndexProjectionIntents.status, "reserved"),
          ),
        )
        .limit(count)
    ).flatMap(({ id, leaseExpiresAt }) =>
      leaseExpiresAt === null ? [] : [[id, leaseExpiresAt] as const],
    ),
  );

/** What one start transaction did with one lease. */
const appendStartOutcome = (
  intentId: ProjectionIntentId,
  {
    startedIds,
    cancelledIds,
    reservedUntil,
    leaseFloor,
    transitionAt,
  }: {
    startedIds: ReadonlySet<ProjectionIntentId>;
    cancelledIds: ReadonlySet<ProjectionIntentId>;
    /** The lease of each revision the transaction left reserved. */
    reservedUntil: ReadonlyMap<ProjectionIntentId, Date>;
    /** The lease the start required (`startAppendBatchTx`). */
    leaseFloor: Date;
    transitionAt: Date;
  },
): CorpusProjectionOfflineStart => {
  if (startedIds.has(intentId)) {
    return { intentId, status: "started" };
  }
  if (cancelledIds.has(intentId)) {
    return { intentId, status: "stale_cancelled" };
  }
  const leaseExpiresAt = reservedUntil.get(intentId);
  if (
    leaseExpiresAt !== undefined &&
    leaseExpiresAt.getTime() > transitionAt.getTime() &&
    leaseExpiresAt.getTime() < leaseFloor.getTime()
  ) {
    return { intentId, status: "not_started", reason: "lease_ends_before_run" };
  }
  return { intentId, status: "lease_lost" };
};

/** A multipart revision owns the same lease throughout its sequential requests. */
export const startCorpusProjectionMultipartAppendTx = async (
  tx: Transaction,
  lease: CorpusProjectionIntentLease,
): Promise<CorpusProjectionAppendStart["status"]> => {
  const status =
    (await startCorpusProjectionAppendBatchTx(tx, { leases: [lease] })).at(0)
      ?.status ?? "lease_lost";
  if (status !== "started") {
    return status;
  }
  await tx
    .update(corpusIndexProjectionIntents)
    .set({
      leaseExpiresAt: sql<Date>`clock_timestamp() + ${CORPUS_PROJECTION_LEASE_MAX_MS} * interval '1 millisecond'`,
    })
    .where(
      and(
        eq(corpusIndexProjectionIntents.id, lease.intentId),
        eq(corpusIndexProjectionIntents.leaseToken, lease.leaseToken),
        lifecycleIs(corpusIndexProjectionIntents.status, "append_started"),
      ),
    );
  return "started";
};

/**
 * Refresh the unknown-outcome fence immediately before a later physical part:
 * the recorded start moves forward to this part, so a barrier taken after a
 * failure covers the last part sent. The intent guard admits exactly this
 * move (same lease, still `append_started`, strictly forward); a clock that
 * did not move forward reads as a lost lease, which sends the revision to
 * cleanup behind the previous part's barrier.
 */
export const continueCorpusProjectionAppendPartTx = async (
  tx: Transaction,
  lease: CorpusProjectionIntentLease,
): Promise<"started" | "lease_lost"> => {
  await lockActiveCorpusProjectionManifestForMutation(
    tx,
    lease.family,
    lease.generation,
  );
  await tx
    .select({ entityId: corpusIndexProjectionStates.entityId })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, lease.family),
        eq(corpusIndexProjectionStates.generation, lease.generation),
        eq(corpusIndexProjectionStates.entityId, lease.entityId),
      ),
    )
    .limit(1)
    .for("update");
  await tx
    .select({ id: corpusIndexProjectionIntents.id })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.id, lease.intentId))
    .limit(1)
    .for("update");
  const transitionAt = await readPostgresClock(tx);
  const continued = await tx
    .update(corpusIndexProjectionIntents)
    .set({
      appendStartedAt: transitionAt,
      leaseExpiresAt: sql<Date>`clock_timestamp() + ${CORPUS_PROJECTION_LEASE_MAX_MS} * interval '1 millisecond'`,
      updatedAt: transitionAt,
    })
    .where(
      and(
        eq(corpusIndexProjectionIntents.id, lease.intentId),
        eq(corpusIndexProjectionIntents.leaseToken, lease.leaseToken),
        lifecycleIs(corpusIndexProjectionIntents.status, "append_started"),
        sql`${corpusIndexProjectionIntents.leaseExpiresAt} > ${transitionAt}::timestamptz`,
        sql`${corpusIndexProjectionIntents.appendStartedAt} < ${transitionAt}::timestamptz`,
        sql`EXISTS (
          SELECT 1 FROM ${corpusIndexProjectionStates} state
          WHERE state.family = ${corpusIndexProjectionIntents.family}
            AND state.generation = ${corpusIndexProjectionIntents.generation}
            AND state.entity_id = ${corpusIndexProjectionIntents.entityId}
            AND state.desired_action = 'upsert'
            AND state.desired_epoch = ${corpusIndexProjectionIntents.epoch}
            AND state.desired_fingerprint = ${corpusIndexProjectionIntents.fingerprint}
            AND state.desired_index_id = ${corpusIndexProjectionIntents.indexId}
        )`,
      ),
    )
    .returning({ id: corpusIndexProjectionIntents.id });
  return continued.length === 1 ? "started" : "lease_lost";
};

type CorpusProjectionAppendFailureFault = "document" | "engine";

export type CorpusProjectionAppendAbandonResult =
  | { status: "cleanup_pending" }
  /** Refused before the engine persisted it: no delete owed. */
  | { status: "withdrawn" }
  | {
      status: "blocked";
      entityId: string;
      kind: CorpusIndexProjectionFailureKind;
      attempts: number;
    }
  | { status: "lease_lost" };

export const CORPUS_PROJECTION_APPEND_UNKNOWN_ATTEMPT_LIMIT = 5;
const CORPUS_PROJECTION_APPEND_REJECTED_ATTEMPT_LIMIT = 2;
export const CORPUS_PROJECTION_APPEND_RETRY_BASE_MS = 5000;
export const CORPUS_PROJECTION_APPEND_RETRY_CAP_MS = 5 * 60_000;

type ProjectionFailureRowsOptions = {
  family: CorpusFamily;
  generation: string;
  entityId: string;
  intentId: ProjectionIntentId;
  leaseToken: string;
  status: "reserved" | "append_started";
};

/** Caller holds the writer lock; state must be locked before its intent. */
const lockProjectionFailureRowsTx = async (
  tx: Transaction,
  {
    family,
    generation,
    entityId,
    intentId,
    leaseToken,
    status,
  }: ProjectionFailureRowsOptions,
) => {
  const [state] = await tx
    .select()
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        eq(corpusIndexProjectionStates.entityId, entityId),
      ),
    )
    .limit(1)
    .for("update");
  const [intent] = await tx
    .select()
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.id, intentId),
        lifecycleIs(corpusIndexProjectionIntents.status, status),
        eq(corpusIndexProjectionIntents.leaseToken, leaseToken),
      ),
    )
    .limit(1)
    .for("update");
  return { state, intent };
};

const isStillDesiredProjection = (
  state: typeof corpusIndexProjectionStates.$inferSelect | undefined,
  intent: typeof corpusIndexProjectionIntents.$inferSelect,
): state is typeof corpusIndexProjectionStates.$inferSelect =>
  state?.desiredAction === "upsert" &&
  state.desiredEpoch === intent.epoch &&
  state.desiredFingerprint === intent.fingerprint &&
  state.desiredIndexId === intent.indexId;

type AppendFailureChargeOptions = {
  state: typeof corpusIndexProjectionStates.$inferSelect;
  appendRequestRevisionCount: number | null;
  transitionAt: Date;
  rejection: CorpusIndexError["rejection"];
  fault: CorpusProjectionAppendFailureFault;
};

type AppendFailureCharge = {
  kind: CorpusIndexProjectionFailureKind;
  workStatus: "blocked" | "retry_scheduled";
  retryNotBefore: Date | null;
  failureAttempts: number;
  appendRequestCap: CorpusIndexProjectionAppendRequestCap;
};

/**
 * What a failed or unproven append costs its entity. Only a document fault
 * sent in a request of its own is charged; one sent with others halves the
 * entity's request cap uncharged
 * (`corpusIndexProjectionHalvedAppendRequestCap`), so one bad revision cannot
 * block the revisions it travelled with, and the rest of its request is
 * retried in requests of half the size rather than one request each.
 */
const appendFailureCharge = ({
  state,
  appendRequestRevisionCount,
  transitionAt,
  rejection,
  fault,
}: AppendFailureChargeOptions): AppendFailureCharge => {
  let kind: CorpusIndexProjectionFailureKind = "append_unknown";
  if (rejection === "definite") {
    kind = "append_rejected";
  } else if (rejection === "transient") {
    kind = "append_transient";
  }
  const isolated = appendRequestRevisionCount === 1;
  const documentFault = fault === "document" && rejection !== "transient";
  const charged = documentFault && isolated;
  const failureAttempts = state.failureAttempts + (charged ? 1 : 0);
  let attemptLimit = CORPUS_PROJECTION_APPEND_UNKNOWN_ATTEMPT_LIMIT;
  if (rejection === "definite") {
    attemptLimit = CORPUS_PROJECTION_APPEND_REJECTED_ATTEMPT_LIMIT;
  }
  const blocked = charged && failureAttempts >= attemptLimit;
  const retryDelayMs = backoffDelay(
    Math.min(Math.max(failureAttempts - 1, 0), 6),
    {
      baseMs: CORPUS_PROJECTION_APPEND_RETRY_BASE_MS,
      maxMs: CORPUS_PROJECTION_APPEND_RETRY_CAP_MS,
    },
  );
  return {
    kind,
    workStatus: blocked ? "blocked" : "retry_scheduled",
    retryNotBefore: blocked
      ? null
      : new Date(transitionAt.getTime() + retryDelayMs),
    failureAttempts,
    appendRequestCap:
      documentFault && !isolated
        ? sharedAppendFailureRequestCap({
            current: corpusIndexProjectionAppendRequestCapOf(state),
            sharedWith: appendRequestRevisionCount,
          })
        : corpusIndexProjectionAppendRequestCapOf(state),
  };
};

/**
 * The request cap a document fault in a shared request leaves: half the
 * request. A revision started before requests recorded their size has no
 * count to halve, so it goes to a request of its own.
 */
const sharedAppendFailureRequestCap = ({
  current,
  sharedWith,
}: {
  current: CorpusIndexProjectionAppendRequestCap;
  sharedWith: number | null;
}): CorpusIndexProjectionAppendRequestCap =>
  sharedWith === null
    ? 1
    : corpusIndexProjectionHalvedAppendRequestCap({ sharedWith, current });

/**
 * How a started ingest revision whose request did not commit leaves
 * `append_started`.
 *
 * - `unknown`: the request may have written anything up to its end. The
 *   revision goes to cleanup behind the barrier counted from its start, and
 *   its cleanup waits past its proof deadline
 *   (`corpusProjectionUnknownAppendCleanupNotBefore`), so the proof cycle's
 *   census can withdraw it first when nothing of it was published.
 * - `refused`: the engine answered that it persisted nothing
 *   (`classifyCorpusIndexIngestAnswer`). In a generation whose hits carry
 *   their revision the revision is withdrawn at once, with its barrier at
 *   the withdrawal, and no delete is owed; the absent census still covers it,
 *   so documents that appear against the engine's word reopen its cleanup,
 *   and readers, given only the copy the state names, never see them. A
 *   `query_only` generation cannot keep such documents from its readers once
 *   a newer revision is appended beside them, so there a refusal still goes
 *   to cleanup (`corpusProjectionWithdrawalIsSafe`).
 */
export type CorpusProjectionFailedAppendExit =
  | {
      type: "unknown";
      rejection: CorpusIndexError["rejection"];
      fault: CorpusProjectionAppendFailureFault;
    }
  | { type: "refused" };

type FailedAppendStartOptions = {
  intentId: ProjectionIntentId;
  leaseToken: string;
  testNow?: Date | undefined;
  errorMessage: string;
  exit: CorpusProjectionFailedAppendExit;
};

/** What leaving `append_started` wrote, and what its entity is charged as. */
type ExitedAppendStart = {
  left: Extract<
    CorpusProjectionAppendAbandonResult,
    { status: "cleanup_pending" | "withdrawn" }
  >;
  rejection: CorpusIndexError["rejection"];
  fault: CorpusProjectionAppendFailureFault;
};

export const abandonCorpusProjectionAppendTx = async (
  tx: Transaction,
  {
    intentId,
    leaseToken,
    testNow,
    errorMessage,
    exit,
  }: FailedAppendStartOptions,
): Promise<CorpusProjectionAppendAbandonResult> => {
  const identities = await tx
    .select({
      family: corpusIndexProjectionIntents.family,
      generation: corpusIndexProjectionIntents.generation,
      entityId: corpusIndexProjectionIntents.entityId,
    })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.id, intentId),
        lifecycleIs(corpusIndexProjectionIntents.status, "append_started"),
        eq(corpusIndexProjectionIntents.leaseToken, leaseToken),
      ),
    )
    .limit(1);
  const identity = identities.at(0);
  if (identity === undefined) {
    return { status: "lease_lost" };
  }
  await lockCorpusIndexProjectionMutationsTx(tx, [identity]);
  const manifest = await lockRegisteredCorpusProjectionManifestForMutation(
    tx,
    identity.family,
    identity.generation,
  );
  const { state, intent } = await lockProjectionFailureRowsTx(tx, {
    ...identity,
    intentId,
    leaseToken,
    status: "append_started",
  });
  if (intent === undefined) {
    return { status: "lease_lost" };
  }
  if (intent.appendStartedAt === null) {
    return panic(`Started projection intent has no start time: ${intent.id}`);
  }
  const transitionAt = testNow ?? (await readPostgresClock(tx));
  const leaving: CorpusProjectionFailedAppendExit =
    exit.type === "refused" && !corpusProjectionWithdrawalIsSafe(manifest)
      ? { type: "unknown", rejection: "transient", fault: "engine" }
      : exit;
  let charged: ExitedAppendStart;
  switch (leaving.type) {
    case "unknown": {
      const barrier = corpusProjectionAppendPublishBarrier(
        { type: "unknown", appendStartedAt: intent.appendStartedAt },
        manifest,
      );
      await tx
        .update(corpusIndexProjectionIntents)
        .set({
          status: "cleanup_pending",
          leaseToken: null,
          leaseExpiresAt: null,
          appendPublishBarrierAt: barrier,
          cleanupNotBefore: corpusProjectionUnknownAppendCleanupNotBefore(
            barrier,
            manifest,
          ),
          lastError: errorMessage.slice(0, 2048),
          updatedAt: transitionAt,
        })
        .where(eq(corpusIndexProjectionIntents.id, intentId));
      charged = {
        left: { status: "cleanup_pending" },
        rejection: leaving.rejection,
        fault: leaving.fault,
      };
      break;
    }
    case "refused":
      if (intent.appendDelivery !== "ingest_api") {
        return panic(
          `Only an ingest request is refused by the engine: ${intent.id}`,
        );
      }
      if (
        (
          await transitionLifecycleRow({
            tx,
            spec: CORPUS_INDEX_INTENT_LIFECYCLE,
            id: intentId,
            options: {
              from: ["append_started"],
              to: WITHDRAWN_STATUS,
              set: {
                leaseToken: null,
                leaseExpiresAt: null,
                appendPublishBarrierAt: transitionAt,
                lastError: errorMessage.slice(0, 2048),
                updatedAt: transitionAt,
              },
            },
            recordTransitionAuditEvent: unauditedProjectionMove,
          })
        ).type === "stale"
      ) {
        return panic(`Locked append start moved under its lock: ${intentId}`);
      }
      // A refusal says nothing of the documents: no one is charged.
      charged = {
        left: { status: "withdrawn" },
        rejection: "transient",
        fault: "engine",
      };
      break;
    default:
      leaving satisfies never;
      return panic(`Unhandled failed append exit: ${String(leaving)}`);
  }
  if (!isStillDesiredProjection(state, intent)) {
    return charged.left;
  }
  const charge = appendFailureCharge({
    state,
    appendRequestRevisionCount: await deliveredTogetherTx(tx, intent),
    transitionAt,
    rejection: charged.rejection,
    fault: charged.fault,
  });
  const updated = await tx
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: charge.workStatus,
      retryNotBefore: charge.retryNotBefore,
      failureAttempts: charge.failureAttempts,
      // The cap carries what the retired mark said; clearing it here drains
      // the mark as the entities it isolated are retried.
      appendMode: "batchable",
      appendRequestCap: charge.appendRequestCap,
      lastFailureKind: charge.kind,
      lastFailureMessage: errorMessage.slice(0, 2048),
      updatedAt: transitionAt,
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.family, intent.family),
        eq(corpusIndexProjectionStates.generation, intent.generation),
        eq(corpusIndexProjectionStates.entityId, intent.entityId),
        lifecycleIs(corpusIndexProjectionStates.desiredAction, "upsert"),
        eq(corpusIndexProjectionStates.desiredEpoch, intent.epoch),
        eq(corpusIndexProjectionStates.desiredFingerprint, intent.fingerprint),
        eq(corpusIndexProjectionStates.desiredIndexId, intent.indexId),
      ),
    )
    .returning({ entityId: corpusIndexProjectionStates.entityId });
  if (updated.length !== 1) {
    return panic(`Projection append failure CAS failed: ${intent.id}`);
  }
  return charge.workStatus === "blocked"
    ? {
        status: "blocked",
        entityId: intent.entityId,
        kind: charge.kind,
        attempts: charge.failureAttempts,
      }
    : charged.left;
};

export type UnparkCorpusProjectionAppendOptions = {
  family: CorpusFamily;
  generation: string;
  entityId: string;
  reason: string;
};

export type CorpusProjectionAppendUnparkResult =
  "unparked" | "not_blocked" | "cleanup_pending";

/**
 * Unpark one blocked entity once no other revision holds its append back
 * (`corpusProjectionAppendGateIsClear`, the reservation queue's own gate);
 * retain singleton retry.
 */
export const unparkCorpusProjectionAppendTx = async (
  tx: Transaction,
  { family, generation, entityId, reason }: UnparkCorpusProjectionAppendOptions,
): Promise<CorpusProjectionAppendUnparkResult> => {
  const normalizedReason = reason.trim();
  if (normalizedReason.length === 0 || normalizedReason.length > 256) {
    return panic(
      "Corpus projection unpark reason must contain 1-256 characters",
    );
  }
  await lockCorpusIndexProjectionMutationsTx(tx, [{ family, generation }]);
  const manifest = await lockRegisteredCorpusProjectionManifestForMutation(
    tx,
    family,
    generation,
  );
  const [state] = await tx
    .select({ workStatus: corpusIndexProjectionStates.workStatus })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        eq(corpusIndexProjectionStates.entityId, entityId),
      ),
    )
    .limit(1)
    .for("update");
  if (state?.workStatus !== "blocked") {
    return "not_blocked";
  }
  const clear = await tx
    .select({ entityId: corpusIndexProjectionStates.entityId })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        eq(corpusIndexProjectionStates.entityId, entityId),
        corpusProjectionAppendGateIsClear(
          corpusIndexRevisionRetrieval(manifest),
        ),
      ),
    )
    .limit(1);
  if (clear.length === 0) {
    return "cleanup_pending";
  }
  await moveCorpusProjectionStatesWorkTx(tx, {
    family,
    generations: [generation],
    move: { type: "requeue", entityIds: [entityId] },
    // Queue bookkeeping on the derived public corpus projection: no tenant
    // data and no actor.
    recordStateWorkAuditEvent: () => undefined,
  });
  const { logger } = await import("@/api/lib/observability/logger");
  logger.info("corpus_projection.append_unparked", {
    family,
    generation,
    entity: entityId,
    reason: normalizedReason,
  });
  return "unparked";
};

const ACCEPTED_STATUS = "append_committed" satisfies CorpusIndexIntentStatus;
const APPLIED_STATUS = "applied" satisfies CorpusIndexIntentStatus;
const WITHDRAWN_STATUS = "withdrawn" satisfies CorpusIndexIntentStatus;

/**
 * The intent lifecycle on the transition owner: the table the database guard
 * is generated from (`CORPUS_INDEX_INTENT_TRANSITIONS`). Moves written
 * through it are compare-and-set on their source status.
 */
const CORPUS_INDEX_INTENT_LIFECYCLE = defineTransitions(
  corpusIndexProjectionIntents,
  CORPUS_INDEX_INTENT_TRANSITIONS,
  { terminal: ["cancelled"] },
);

/**
 * Bookkeeping on the derived public corpus projection: the corpus write it
 * follows was audited where it happened, so its moves record no event.
 */
const unauditedProjectionMove = async (): Promise<void> => {
  await Promise.resolve();
};
const CLEANUP_PENDING_STATUS =
  "cleanup_pending" satisfies CorpusIndexIntentStatus;
const STALE_ACCEPTED_APPEND_MESSAGE =
  "projection desired state changed after append accepted";

type AcceptedProjectionAppend = {
  intentId: ProjectionIntentId;
  leaseToken: string;
  /** Documents the accepted request wrote for this revision. */
  documentCount: number;
};

/**
 * The recorded reason of a revision whose indexer was killed at its deadline
 * with the revision alone in its file: stored on the intent with its record,
 * and on its entity when that failure is charged, so blocks of this kind can
 * be found and unparked together.
 */
export const CORPUS_PROJECTION_OFFLINE_LONE_KILL_MESSAGE =
  "offline projection revision kept its indexer running to its kill deadline alone";

type RecordAcceptedCorpusProjectionAppendsOptions = {
  /** Revisions of one index whose append the engine accepted. */
  accepted: readonly AcceptedProjectionAppend[];
  /**
   * How every revision of the batch travelled; each must have started so.
   * An offline record states what a failure of its revisions is charged to
   * (`CORPUS_INDEX_APPEND_FAULTS`), stored with the commit for any prover.
   */
  delivery:
    | { type: "ingest_api" }
    | {
        type: "offline_indexer";
        fault: CorpusIndexAppendFault;
        /**
         * Killed at its deadline alone in its file: recorded with
         * `CORPUS_PROJECTION_OFFLINE_LONE_KILL_MESSAGE`.
         */
        killedAlone?: boolean;
      };
  testNow?: Date | undefined;
};

type RecordedCorpusProjectionAppend =
  | { status: "accepted"; intentId: ProjectionIntentId }
  | { status: "stale_cleanup_pending"; intentId: ProjectionIntentId }
  | { status: "lease_lost"; intentId: ProjectionIntentId };

type ProjectionRowsByIntent = {
  states: Map<string, typeof corpusIndexProjectionStates.$inferSelect>;
  intents: Map<
    ProjectionIntentId,
    typeof corpusIndexProjectionIntents.$inferSelect
  >;
};

type LockAcceptedProjectionRowsOptions = {
  intentIds: readonly ProjectionIntentId[];
  /** The one index every revision must belong to. */
  indexId: string | null;
  /**
   * Also lock the revisions the states name, in a generation whose hits
   * carry their revision (a proof retires them there); a `query_only`
   * generation never retires one, so its locks stay as they were.
   */
  lockNamedRevisions: boolean;
};

type LockedAcceptedProjectionRows = ProjectionRowsByIntent & {
  manifest: CorpusIndexManifest;
  /** The revisions the states name as applied, by id, when asked for. */
  namedRevisions: ReadonlyMap<
    ProjectionIntentId,
    typeof corpusIndexProjectionIntents.$inferSelect
  >;
};

/**
 * Lock the rows one accept or proof transaction decides on, in the order the
 * other projection writers take them: the mutation fence, the generation's
 * manifest, the states by entity, then the intents. One call covers one
 * index, so one generation.
 */
const lockAcceptedProjectionRowsTx = async (
  tx: Transaction,
  { intentIds, indexId, lockNamedRevisions }: LockAcceptedProjectionRowsOptions,
): Promise<LockedAcceptedProjectionRows | null> => {
  const identities = await tx
    .select({
      family: corpusIndexProjectionIntents.family,
      generation: corpusIndexProjectionIntents.generation,
      entityId: corpusIndexProjectionIntents.entityId,
      indexId: corpusIndexProjectionIntents.indexId,
    })
    .from(corpusIndexProjectionIntents)
    .where(inArray(corpusIndexProjectionIntents.id, [...intentIds]));
  const identity = identities.at(0);
  if (identity === undefined) {
    return null;
  }
  if (
    identities.some(
      ({ family, generation, indexId: rowIndexId }) =>
        family !== identity.family ||
        generation !== identity.generation ||
        rowIndexId !== (indexId ?? identity.indexId),
    )
  ) {
    return panic("Accepted projection appends must name one index");
  }
  await lockCorpusIndexProjectionMutationsTx(tx, [identity]);
  const manifest = await lockRegisteredCorpusProjectionManifestForMutation(
    tx,
    identity.family,
    identity.generation,
  );
  const { states, intents, namedRevisions } =
    await lockCorpusProjectionAcceptedRows(tx, {
      family: identity.family,
      generation: identity.generation,
      entityIds: [...new Set(identities.map(({ entityId }) => entityId))],
      intentIds,
      lockNamedRevisions:
        lockNamedRevisions &&
        corpusIndexRevisionRetrieval(manifest).type === "stored",
    });
  return {
    manifest,
    states: new Map(states.map((state) => [state.entityId, state])),
    intents: new Map(intents.map((intent) => [intent.id, intent])),
    namedRevisions: new Map(
      namedRevisions.map((revision) => [revision.id, revision]),
    ),
  };
};

const validateAcceptedBatch = (intentIds: readonly ProjectionIntentId[]) => {
  if (
    intentIds.length === 0 ||
    intentIds.length > CORPUS_PROJECTION_APPEND_MAX_REVISIONS ||
    new Set(intentIds).size !== intentIds.length
  ) {
    panic(
      `Accepted projection appends must name 1 to ${CORPUS_PROJECTION_APPEND_MAX_REVISIONS} unique revisions`,
    );
  }
};

/**
 * Record the engine's acceptance of started appends. Each revision whose lease
 * still holds releases it and becomes `append_committed` with its document
 * count, its acceptance instant and the publish barrier counted from it; from
 * then on no owner is needed, because only presence evidence applies it. The
 * instant is read from PostgreSQL after the receipt, so it is never earlier
 * than the acceptance and the barrier stays sound. A revision whose desired
 * state moved meanwhile goes to cleanup behind the same barrier instead.
 *
 * An offline revision is recorded once its indexer has exited or been
 * killed, with the count its start stored. Its indexer published all it ever
 * will before that, so its barrier is the record itself; whether an inexact
 * count is final is still judged from its kill deadline, never from the exit
 * a caller reports (`settleCommittedCorpusProjectionAppendsTx`).
 */
export const recordAcceptedCorpusProjectionAppendsTx = async (
  tx: Transaction,
  { accepted, delivery, testNow }: RecordAcceptedCorpusProjectionAppendsOptions,
): Promise<RecordedCorpusProjectionAppend[]> => {
  // audit: skip - append bookkeeping on the derived public corpus projection
  validateAcceptedBatch(accepted.map(({ intentId }) => intentId));
  if (
    accepted.some(
      ({ documentCount }) =>
        !Number.isSafeInteger(documentCount) || documentCount < 1,
    )
  ) {
    return panic("Projection append document count must be a positive integer");
  }
  const rows = await lockAcceptedProjectionRowsTx(tx, {
    intentIds: accepted.map(({ intentId }) => intentId),
    indexId: null,
    lockNamedRevisions: false,
  });
  if (rows === null) {
    return accepted.map(({ intentId }) => ({ status: "lease_lost", intentId }));
  }
  const transitionAt = testNow ?? (await readPostgresClock(tx));
  const outcomes = accepted.map(({ intentId, leaseToken, documentCount }) => {
    const intent = rows.intents.get(intentId);
    if (
      intent?.status !== "append_started" ||
      intent.leaseToken !== leaseToken
    ) {
      return { status: "lease_lost", intentId, documentCount } as const;
    }
    if (intent.appendDelivery !== delivery.type) {
      return panic(
        `Projection append recorded as ${delivery.type} started as ${intent.appendDelivery}: ${intent.id}`,
      );
    }
    if (
      intent.appendDelivery === "offline_indexer" &&
      intent.expectedDocumentCount !== documentCount
    ) {
      return panic(`Projection append document count changed: ${intent.id}`);
    }
    return isStillDesiredProjection(rows.states.get(intent.entityId), intent)
      ? ({
          status: "accepted",
          intentId,
          documentCount,
          delivery: intent.appendDelivery,
        } as const)
      : ({ status: "stale_cleanup_pending", intentId, documentCount } as const);
  });
  const written = outcomes.filter(({ status }) => status !== "lease_lost");
  if (written.length > 0) {
    const byIntent = (
      selected: readonly { intentId: ProjectionIntentId }[],
      value: (outcome: (typeof written)[number]) => SQL,
      fallback: SQL,
    ) =>
      sqlCaseFragment({
        operand: sql`${corpusIndexProjectionIntents.id}`,
        branches: written
          .filter(({ intentId }) =>
            selected.some((outcome) => outcome.intentId === intentId),
          )
          .map(
            (outcome) =>
              sql`WHEN ${outcome.intentId}::uuid THEN ${value(outcome)}`,
          ),
        fallback,
      });
    const stale = written.filter(
      ({ status }) => status === "stale_cleanup_pending",
    );
    // A revision whose desired state moved meanwhile was accepted all the
    // same: it records the acceptance and its barrier and goes to cleanup
    // behind that barrier instead of awaiting proof.
    const fence = corpusProjectionUnrecordedAppendCleanupFence(
      rows.manifest,
      transitionAt,
    );
    // An offline run is recorded once its indexer has exited, and it
    // published everything it will before exiting: its barrier is the record
    // itself, with no commit window to wait out.
    const exited = written.filter(
      (outcome) =>
        outcome.status === "accepted" && outcome.delivery === "offline_indexer",
    );
    const exitedBarrier = corpusProjectionAppendPublishBarrier(
      { type: "offline_exited", exitedBy: transitionAt },
      rows.manifest,
    );
    const recorded = await tx
      .update(corpusIndexProjectionIntents)
      .set({
        status: byIntent(
          stale,
          () => sql`${CLEANUP_PENDING_STATUS}`,
          sql`${ACCEPTED_STATUS}`,
        ),
        leaseToken: null,
        leaseExpiresAt: null,
        appendCommittedAt: transitionAt,
        appendPublishBarrierAt: byIntent(
          exited,
          () => sql`${exitedBarrier}::timestamptz`,
          fence.appendPublishBarrierAt,
        ),
        cleanupNotBefore: byIntent(
          stale,
          () => fence.cleanupNotBefore,
          sql`NULL`,
        ),
        expectedDocumentCount: byIntent(
          written,
          ({ documentCount }) => sql`${documentCount}::integer`,
          sql`${corpusIndexProjectionIntents.expectedDocumentCount}`,
        ),
        lastError: byIntent(
          stale,
          () => sql`${STALE_ACCEPTED_APPEND_MESSAGE}`,
          delivery.type === "offline_indexer" && delivery.killedAlone === true
            ? sql`${CORPUS_PROJECTION_OFFLINE_LONE_KILL_MESSAGE}`
            : sql`${corpusIndexProjectionIntents.lastError}`,
        ),
        appendFault:
          delivery.type === "offline_indexer" ? delivery.fault : null,
        updatedAt: transitionAt,
      })
      .where(
        and(
          inArray(
            corpusIndexProjectionIntents.id,
            written.map(({ intentId }) => intentId),
          ),
          lifecycleIs(corpusIndexProjectionIntents.status, "append_started"),
        ),
      )
      .returning({ id: corpusIndexProjectionIntents.id });
    if (recorded.length !== written.length) {
      return panic(
        `Projection acceptance recorded ${recorded.length} of ${written.length} locked revisions`,
      );
    }
  }
  return outcomes.map(({ status, intentId }) => ({ status, intentId }));
};

/**
 * What a census may decide a committed revision on.
 *
 * `censusStart` dates when the census looked at the engine; `publication` is
 * what the engine's shard positions said before it, for the census's index
 * (`observeCorpusProjectionPublication`).
 *
 * An ingest revision:
 * - applies on an exact count once its publication is final, or, when the
 *   positions could not prove it, once the census started past its barrier;
 *   an exact count before then may still be followed by a duplicated
 *   delivery publishing late, which would show the revision twice;
 * - retires on a count above what it wrote at once (a count never falls), and
 *   on an absent or partial count only once its publication is final. No
 *   clock retires it: an engine that publishes late keeps it waiting.
 *
 * An offline revision's inexact count is final only for a census that
 * started once its indexer had certainly ended. Then an empty count withdraws
 * it and any other retires it.
 */
export type CorpusProjectionProofTiming = {
  type: "after_barrier";
  censusStart: CorpusProjectionCensusStart;
  publication: CorpusProjectionPublication;
};

type ProveAcceptedCorpusProjectionAppendsOptions = {
  indexId: string;
  /** One exact census of committed revisions of `indexId`. */
  census: CorpusProjectionPresenceCensus;
  timing: CorpusProjectionProofTiming;
  testNow?: Date | undefined;
};

export type AcceptedCorpusProjectionAppendProof =
  | { status: "applied"; intentId: ProjectionIntentId; entityId: string }
  /** Another prover applied it first. */
  | { status: "already_applied"; intentId: ProjectionIntentId }
  | { status: "stale_cleanup_pending"; intentId: ProjectionIntentId }
  | { status: "unproven_cleanup_pending"; intentId: ProjectionIntentId }
  /** Offline, and empty in a census that started after its indexer ended. */
  | { status: "withdrawn"; intentId: ProjectionIntentId }
  | {
      status: "blocked";
      intentId: ProjectionIntentId;
      entityId: string;
      kind: CorpusIndexProjectionFailureKind;
      attempts: number;
    }
  /** Not yet provably published, nor provably never to be. */
  | { status: "awaiting_publication"; intentId: ProjectionIntentId }
  /** No longer committed: erasure or an earlier proof moved it. */
  | { status: "not_accepted"; intentId: ProjectionIntentId };

const UNPUBLISHED_APPEND_MESSAGE =
  "projection append was not exactly present once the engine had published past it";
const EXCESS_APPEND_MESSAGE =
  "projection append counted more documents than it wrote";
const UNDELIVERED_OFFLINE_APPEND_MESSAGE =
  "offline projection append was not exactly present once its indexer had ended";
const WITHDRAWN_OFFLINE_APPEND_MESSAGE =
  "offline projection append was absent once its indexer had ended";

type ProofDecision =
  | { type: "settled"; outcome: AcceptedCorpusProjectionAppendProof }
  | {
      type: "apply";
      intent: typeof corpusIndexProjectionIntents.$inferSelect;
    }
  | {
      type: "stale";
      intent: typeof corpusIndexProjectionIntents.$inferSelect;
    }
  | {
      type: "unproven";
      intent: typeof corpusIndexProjectionIntents.$inferSelect;
      charge: AppendFailureCharge;
      message: string;
    }
  | {
      type: "withdraw";
      intent: typeof corpusIndexProjectionIntents.$inferSelect;
      /** Null for a revision its state no longer wants: nothing to retry. */
      charge: AppendFailureCharge | null;
      message: string;
    };

/** A committed revision a census did not count exactly, or never counted. */
type UnprovenCommittedRevision = {
  revision: ProjectionIntentId;
  expectedDocumentCount: number;
  observedDocumentCount: number | null;
};

/** A count above what the append wrote is never proof; it is reported. */
const logExcessCounts = async (
  indexId: string,
  excess: readonly UnprovenCommittedRevision[],
): Promise<void> => {
  if (excess.length === 0) {
    return;
  }
  const { logger } = await import("@/api/lib/observability/logger");
  for (const revision of excess) {
    logger.warn("corpus_projection.append_excess", {
      indexId,
      revision: revision.revision,
      expected: revision.expectedDocumentCount,
      observed: revision.observedDocumentCount,
    });
  }
};

type SettleCommittedCorpusProjectionAppendsOptions = {
  indexId: string;
  proofs: readonly CorpusProjectionPresenceProof[];
  unproven: readonly UnprovenCommittedRevision[];
  timing: CorpusProjectionProofTiming;
  testNow?: Date | undefined;
};

/**
 * The one transition out of `append_committed` for the append path. A revision
 * becomes `applied`, with its authoritative state, only against presence
 * evidence the census constructed. A revision whose desired state moved goes
 * to cleanup behind its stored barrier; one not exactly present goes to
 * cleanup when its timing says so. Every branch is a compare-and-set on
 * `append_committed` under the state and intent locks, so two provers of the
 * same revision cannot both act on it.
 */
const settleCommittedCorpusProjectionAppendsTx = async (
  tx: Transaction,
  {
    indexId,
    proofs,
    unproven,
    timing,
    testNow,
  }: SettleCommittedCorpusProjectionAppendsOptions,
): Promise<AcceptedCorpusProjectionAppendProof[]> => {
  if (proofs.some((proof) => proof.indexId !== indexId)) {
    return panic(`Projection presence proof names another index: ${indexId}`);
  }
  const intentIds = [
    ...proofs.map(({ revision }) => revision),
    ...unproven.map(({ revision }) => revision),
  ];
  validateAcceptedBatch(intentIds);
  const rows = await lockAcceptedProjectionRowsTx(tx, {
    intentIds,
    indexId,
    lockNamedRevisions: true,
  });
  if (rows === null) {
    return intentIds.map((intentId) => ({ status: "not_accepted", intentId }));
  }
  const { manifest, states, intents, namedRevisions } = rows;
  const transitionAt = testNow ?? (await readPostgresClock(tx));
  const locked = (intentId: ProjectionIntentId, documentCount: number) => {
    const intent = intents.get(intentId);
    if (
      intent !== undefined &&
      intent.expectedDocumentCount !== null &&
      intent.expectedDocumentCount !== documentCount
    ) {
      return panic(`Projection append document count changed: ${intent.id}`);
    }
    return intent;
  };
  const context: ProofContext = {
    states,
    manifest,
    timing,
    transitionAt,
    delivered: await readOfflineDeliveredCountsTx(
      tx,
      [...intents.values()].flatMap(({ appendRequestId }) =>
        appendRequestId === null ? [] : [appendRequestId],
      ),
    ),
  };
  const excess: UnprovenCommittedRevision[] = [];
  const decisions: ProofDecision[] = [
    ...proofs.map((proof) =>
      decideProvenRevision(
        context,
        proof.revision,
        locked(proof.revision, proof.documentCount),
      ),
    ),
    ...unproven.map((revision) =>
      decideUnprovenRevision(
        context,
        revision,
        locked(revision.revision, revision.expectedDocumentCount),
        excess,
      ),
    ),
  ];

  await logExcessCounts(indexId, excess);
  const transitions = decisions.flatMap((decision) =>
    decision.type === "settled" ? [] : [decision],
  );
  if (transitions.length > 0) {
    await writeCorpusProjectionProofTransitionsTx(tx, {
      manifest,
      transitions,
      transitionAt,
      states,
      // A named revision another proof applied after this one's census read
      // it is locked among the accepted ones.
      namedRevisions: new Map([...intents, ...namedRevisions]),
    });
  }
  return decisions.map(proofOutcomeOf);
};

type CommittedIntentRow = typeof corpusIndexProjectionIntents.$inferSelect;

/** What every decision of one proof transaction reads. */
type ProofContext = {
  states: ReadonlyMap<string, typeof corpusIndexProjectionStates.$inferSelect>;
  manifest: CorpusIndexManifest;
  timing: CorpusProjectionProofTiming;
  transitionAt: Date;
  /** Revisions each offline request of the proof delivered together. */
  delivered: ReadonlyMap<string, number>;
};

/** Outcomes of a revision this proof can no longer act on, or null. */
const supersededDecision = (
  { states }: ProofContext,
  intentId: ProjectionIntentId,
  intent: CommittedIntentRow | undefined,
): ProofDecision | null => {
  if (intent === undefined) {
    return { type: "settled", outcome: { status: "not_accepted", intentId } };
  }
  const state = states.get(intent.entityId);
  if (intent.status === "applied" && state?.appliedRevision === intent.id) {
    return {
      type: "settled",
      outcome: { status: "already_applied", intentId },
    };
  }
  if (intent.status !== "append_committed" || intent.leaseToken !== null) {
    return { type: "settled", outcome: { status: "not_accepted", intentId } };
  }
  return null;
};

/**
 * Whether this census is final for an offline revision: it started once the
 * revision's indexer had certainly ended, both instants read from the
 * PostgreSQL clock. The transaction's own clock comes after the census and
 * cannot say when it looked.
 */
const censusFollowsOfflineEnd = (
  { manifest, timing }: ProofContext,
  intent: CommittedIntentRow,
): boolean => {
  if (intent.appendDelivery !== "offline_indexer") {
    return false;
  }
  const startedAt =
    intent.appendStartedAt ??
    panic(`Committed projection intent has no start: ${intent.id}`);
  return (
    corpusProjectionOfflineIndexerEndedAt(startedAt, manifest).getTime() <=
    timing.censusStart.at.getTime()
  );
};

/**
 * Whether a committed revision's failure to be counted exactly may be charged
 * to its documents. Never for an ingest revision: the engine accepted every
 * one of its documents with an exact receipt, so what it then fails to
 * publish once (a lost write-ahead log, a duplicated delivery) is the
 * engine's, and is retried uncharged
 * at the same request size. An offline one only when its commit recorded that
 * the indexer ran to its own verdict (`CORPUS_INDEX_APPEND_FAULTS`).
 */
const committedFaultIsDocuments = (intent: CommittedIntentRow): boolean => {
  if (intent.appendDelivery !== "offline_indexer") {
    return false;
  }
  const fault =
    intent.appendFault ??
    panic(`Committed offline projection intent has no fault: ${intent.id}`);
  switch (fault) {
    case "documents":
      return true;
    case "killed":
    case "none":
      return false;
    default:
      fault satisfies never;
      return panic(`Unhandled append fault: ${String(fault)}`);
  }
};

/**
 * When the census behind a decision looked at the engine. A census that
 * started before the barrier says nothing about what the engine published by
 * then, so the barrier is compared with when it looked, not with when the
 * proof settled.
 */
const censusLookedAt = ({ timing }: ProofContext): Date =>
  timing.censusStart.at;

/**
 * Whether the engine's positions prove an ingest revision's publication is
 * final: accepted before the instant through which its index has published.
 */
const publicationIsFinal = (
  { timing }: ProofContext,
  intent: CommittedIntentRow,
): boolean => {
  if (timing.publication.type !== "published_through") {
    return false;
  }
  const { through } = timing.publication;
  const acceptedAt =
    intent.appendCommittedAt ??
    panic(`Committed projection intent has no acceptance: ${intent.id}`);
  return through.indexId === intent.indexId && through.covers(acceptedAt);
};

const committedBarrierOf = (intent: CommittedIntentRow) =>
  intent.appendPublishBarrierAt ??
  panic(`Committed projection intent has no barrier: ${intent.id}`);

const awaitingPublication = (intent: CommittedIntentRow): ProofDecision => ({
  type: "settled",
  outcome: { status: "awaiting_publication", intentId: intent.id },
});

/** A revision the census counted exactly: applied once its barrier passed. */
const decideProvenRevision = (
  context: ProofContext,
  intentId: ProjectionIntentId,
  intent: CommittedIntentRow | undefined,
): ProofDecision => {
  const superseded = supersededDecision(context, intentId, intent);
  if (superseded !== null) {
    return superseded;
  }
  const committed = intent ?? panic(`Lost proven intent ${intentId}`);
  if (
    !isStillDesiredProjection(context.states.get(committed.entityId), committed)
  ) {
    return { type: "stale", intent: committed };
  }
  const final =
    committed.appendDelivery !== "offline_indexer" &&
    publicationIsFinal(context, committed);
  return final ||
    censusLookedAt(context).getTime() >= committedBarrierOf(committed).getTime()
    ? { type: "apply", intent: committed }
    : awaitingPublication(committed);
};

/**
 * A revision the census did not count exactly. An offline one is decided only
 * by a census that started after its indexer had certainly ended: empty, it is
 * withdrawn; otherwise it is retired. An ingest one counted in excess is
 * retired at once; absent or partial, it is retired only once the engine's
 * positions prove its publication final, and waits otherwise.
 */
const decideUnprovenRevision = (
  context: ProofContext,
  revision: UnprovenCommittedRevision,
  intent: CommittedIntentRow | undefined,
  excess: UnprovenCommittedRevision[],
): ProofDecision => {
  const superseded = supersededDecision(context, revision.revision, intent);
  if (superseded !== null) {
    return superseded;
  }
  const { transitionAt } = context;
  const committed =
    intent ?? panic(`Lost unproven intent ${revision.revision}`);
  const state =
    context.states.get(committed.entityId) ??
    panic(`Committed projection intent has no state: ${committed.id}`);
  const offlineFinal = censusFollowsOfflineEnd(context, committed);
  const stillDesired = isStillDesiredProjection(state, committed);
  // The revisions delivered together with this one: an ingest request's own
  // count, or for an offline request the rows that actually started, never
  // its planned total.
  const deliveredTogether =
    committed.appendRequestId === null
      ? committed.appendRequestRevisionCount
      : (context.delivered.get(committed.appendRequestId) ??
        panic(`Offline request has no delivered count: ${committed.id}`));
  const charge = (
    rejection: CorpusIndexError["rejection"],
    fault: CorpusProjectionAppendFailureFault = "document",
  ) =>
    appendFailureCharge({
      state,
      appendRequestRevisionCount: deliveredTogether,
      transitionAt,
      rejection,
      fault: committedFaultIsDocuments(committed) ? fault : "engine",
    });
  // Nothing of the revision reached the index and nothing can any more, so no
  // delete is owed, and no maturity waited for: the entity may be reserved
  // again once its retry is due. An empty run of several revisions cannot say
  // which, if any, was at fault, so such a withdrawal charges no one and keeps
  // the entity batched; its next request is capped instead
  // (`corpusProjectionOfflineRequestCap`). Alone in a request its indexer ran
  // to a verdict, it is a document fault like any other; one whose delivery
  // says nothing about its documents is never charged. A state that moved on
  // has nothing to retry. A lone kill keeps the reason its record stored.
  const killedAlone =
    committed.lastError === CORPUS_PROJECTION_OFFLINE_LONE_KILL_MESSAGE;
  if (offlineFinal && revision.observedDocumentCount === 0) {
    const isolated = deliveredTogether === 1;
    return {
      type: "withdraw",
      intent: committed,
      message: killedAlone
        ? CORPUS_PROJECTION_OFFLINE_LONE_KILL_MESSAGE
        : WITHDRAWN_OFFLINE_APPEND_MESSAGE,
      charge: stillDesired
        ? charge("unknown", isolated ? "document" : "engine")
        : null,
    };
  }
  if (!stillDesired) {
    return { type: "stale", intent: committed };
  }
  if (
    revision.observedDocumentCount !== null &&
    revision.observedDocumentCount > revision.expectedDocumentCount
  ) {
    excess.push(revision);
  }
  const retire = (
    rejection: CorpusIndexError["rejection"],
    message: string,
  ): ProofDecision => ({
    type: "unproven",
    intent: committed,
    message,
    charge: charge(rejection),
  });
  if (committed.appendDelivery === "offline_indexer") {
    return offlineFinal
      ? retire(
          "unknown",
          killedAlone
            ? CORPUS_PROJECTION_OFFLINE_LONE_KILL_MESSAGE
            : UNDELIVERED_OFFLINE_APPEND_MESSAGE,
        )
      : awaitingPublication(committed);
  }
  if (
    revision.observedDocumentCount !== null &&
    revision.observedDocumentCount > revision.expectedDocumentCount
  ) {
    return retire("unknown", EXCESS_APPEND_MESSAGE);
  }
  return publicationIsFinal(context, committed)
    ? retire("unknown", UNPUBLISHED_APPEND_MESSAGE)
    : awaitingPublication(committed);
};

const blockedOutcome = (
  intent: CommittedIntentRow,
  charge: AppendFailureCharge,
): AcceptedCorpusProjectionAppendProof => ({
  status: "blocked",
  intentId: intent.id,
  entityId: intent.entityId,
  kind: charge.kind,
  attempts: charge.failureAttempts,
});

const proofOutcomeOf = (
  decision: ProofDecision,
): AcceptedCorpusProjectionAppendProof => {
  switch (decision.type) {
    case "settled":
      return decision.outcome;
    case "apply":
      return {
        status: "applied",
        intentId: decision.intent.id,
        entityId: decision.intent.entityId,
      };
    case "stale":
      return { status: "stale_cleanup_pending", intentId: decision.intent.id };
    case "unproven":
      return decision.charge.workStatus === "blocked"
        ? blockedOutcome(decision.intent, decision.charge)
        : {
            status: "unproven_cleanup_pending",
            intentId: decision.intent.id,
          };
    case "withdraw":
      return decision.charge?.workStatus === "blocked"
        ? blockedOutcome(decision.intent, decision.charge)
        : { status: "withdrawn", intentId: decision.intent.id };
    default:
      decision satisfies never;
      return panic(`Unhandled proof decision: ${String(decision)}`);
  }
};

/** Act on one exact census of committed revisions of one index. */
export const proveAcceptedCorpusProjectionAppendsTx = async (
  tx: Transaction,
  {
    indexId,
    census: { proofs, unproven },
    timing,
    testNow,
  }: ProveAcceptedCorpusProjectionAppendsOptions,
): Promise<AcceptedCorpusProjectionAppendProof[]> =>
  await settleCommittedCorpusProjectionAppendsTx(tx, {
    indexId,
    proofs,
    unproven,
    timing,
    testNow,
  });

/** Not exported, so only a read of the database clock constructs one. */
const CENSUS_START_CONSTRUCTION: unique symbol = Symbol(
  "corpus projection census start",
);

/**
 * A PostgreSQL clock reading taken before a census was sent, so the census
 * observed the engine no earlier than `at`. An offline revision's count is
 * final only for a census that started once its indexer had certainly ended
 * (`corpusProjectionOfflineIndexerEndedAt`); the instant the proof commits
 * comes after the census and proves nothing about when it looked. The field
 * is private and the constructor gated, so a caller cannot date a census
 * later than the clock it read.
 */
class CorpusProjectionCensusStart {
  readonly #at: Date;

  constructor(construction: typeof CENSUS_START_CONSTRUCTION, at: Date) {
    if (construction !== CENSUS_START_CONSTRUCTION) {
      panic("Corpus projection census start has a foreign constructor");
    }
    if (!Number.isFinite(at.getTime())) {
      panic("Corpus projection census start is not an instant");
    }
    this.#at = at;
  }

  get at() {
    return this.#at;
  }
}

/**
 * Date a census before it is sent: the PostgreSQL clock now, or a test's own
 * instant. Callers that census revisions they read some other way take it
 * here, before the census, and hand it to the proof.
 */
export const readCorpusProjectionCensusStartTx = async (
  tx: Transaction,
  { testNow }: { testNow?: Date | undefined } = {},
): Promise<CorpusProjectionCensusStart> =>
  new CorpusProjectionCensusStart(
    CENSUS_START_CONSTRUCTION,
    testNow ?? (await readPostgresClock(tx)),
  );

type ProvableCorpusProjectionAppends = {
  indexId: string;
  revisions: { revision: ProjectionIntentId; documentCount: number }[];
  /** Read before the revisions, so before any census of them. */
  censusStart: CorpusProjectionCensusStart;
};

type ProvableScope<Family extends CorpusFamily> =
  CorpusProjectionAppendScopedWorkOptions<Family> & {
    generation: string;
    testNow?: Date | undefined;
  };

/**
 * An ingest revision whose request never answered and no cleanup claim has
 * tried: the rows `corpus_index_projection_intents_unknown_ingest_idx` holds.
 */
const unknownIngestRevision = and(
  lifecycleIs(corpusIndexProjectionIntents.status, "cleanup_pending"),
  lifecycleIs(corpusIndexProjectionIntents.appendDelivery, "ingest_api"),
  isNull(corpusIndexProjectionIntents.appendCommittedAt),
  lifecycleCountIs(corpusIndexProjectionIntents.cleanupAttempts, 0),
);

/** One the census may resolve now: past its barrier, its cleanup not yet due. */
const unresolvedUnknownIngestRevision = (now: Date | SQL) =>
  and(
    unknownIngestRevision,
    sql`${corpusIndexProjectionIntents.appendPublishBarrierAt} <= ${now}::timestamptz`,
    sql`${corpusIndexProjectionIntents.cleanupNotBefore} > ${now}::timestamptz`,
  );

type UnresolvedUnknownCorpusProjectionAppends = {
  indexId: string;
  revisions: ProjectionIntentId[];
  /** Read before the revisions, so before any census of them. */
  censusStart: CorpusProjectionCensusStart;
};

type UnknownCorpusProjectionAppendQueryOptions = {
  family: CorpusFamily;
  generation: string;
  scopedEntityIds: readonly string[] | null;
};

type UnresolvedUnknownCorpusProjectionAppendQueryOptions =
  UnknownCorpusProjectionAppendQueryOptions & { now: Date };

const unknownCorpusProjectionAppendScope = ({
  family,
  generation,
  scopedEntityIds,
}: UnknownCorpusProjectionAppendQueryOptions) =>
  and(
    eq(corpusIndexProjectionIntents.family, family),
    eq(corpusIndexProjectionIntents.generation, generation),
    scopedEntityIds === null
      ? undefined
      : inArray(corpusIndexProjectionIntents.entityId, [...scopedEntityIds]),
  );

/**
 * The first index in index order after `after` (or within `scopedIndexId`)
 * holding any unknown ingest revision, resolvable now or not: one descent of
 * `corpus_index_projection_intents_unknown_ingest_idx`. Whether it holds one
 * the census may resolve now is a page read of that index
 * (`unresolvedUnknownCorpusProjectionAppendPageQuery`), so revisions still
 * before their barrier are never walked one by one, however many an incident
 * leaves.
 */
export const unknownCorpusProjectionAppendIndexQuery = (
  tx: Transaction,
  options: UnknownCorpusProjectionAppendQueryOptions & {
    scopedIndexId: string | null;
    after: string | null;
  },
) =>
  tx
    .select({ indexId: corpusIndexProjectionIntents.indexId })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        unknownCorpusProjectionAppendScope(options),
        unknownIngestRevision,
        options.scopedIndexId === null
          ? undefined
          : eq(corpusIndexProjectionIntents.indexId, options.scopedIndexId),
        options.after === null
          ? undefined
          : gt(corpusIndexProjectionIntents.indexId, options.after),
      ),
    )
    .orderBy(asc(corpusIndexProjectionIntents.indexId))
    .limit(1);

/**
 * One index's unresolved unknown ingest revisions, oldest barrier first: a
 * range of the index's barriers no older than the census window, its cleanup
 * instant checked in the index.
 * Within a generation the cleanup instant is the barrier plus a fixed delay
 * (`corpusProjectionUnknownAppendCleanupNotBefore`), so this is also the
 * order their cleanups fall due.
 */
export const unresolvedUnknownCorpusProjectionAppendPageQuery = (
  tx: Transaction,
  options: UnresolvedUnknownCorpusProjectionAppendQueryOptions & {
    indexId: string;
    limit: number;
  },
) =>
  tx
    .select({ revision: corpusIndexProjectionIntents.id })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        unknownCorpusProjectionAppendScope(options),
        eq(corpusIndexProjectionIntents.indexId, options.indexId),
        unresolvedUnknownIngestRevision(options.now),
        // The range's lower end: a revision whose barrier is further back
        // than the census window is due for cleanup, so it is not walked.
        sql`${corpusIndexProjectionIntents.appendPublishBarrierAt} > ${new Date(
          options.now.getTime() -
            corpusProjectionUnknownAppendCensusWindowMs(
              requireCorpusIndexManifest(options.family, options.generation),
            ),
        )}::timestamptz`,
      ),
    )
    .orderBy(
      asc(corpusIndexProjectionIntents.appendPublishBarrierAt),
      asc(corpusIndexProjectionIntents.cleanupNotBefore),
      asc(corpusIndexProjectionIntents.id),
    )
    .limit(options.limit);

/**
 * The first index after `after` (or the scoped one) holding an unknown
 * ingest revision the census may resolve now: one descent per index holding
 * any, and one page probe of each.
 */
const firstUnresolvedUnknownIndexAfter = async (
  tx: Transaction,
  options: UnresolvedUnknownCorpusProjectionAppendQueryOptions & {
    scopedIndexId: string | null;
    after: string | null;
  },
): Promise<string | undefined> => {
  const candidate = (
    await unknownCorpusProjectionAppendIndexQuery(tx, options)
  ).at(0)?.indexId;
  if (candidate === undefined) {
    return undefined;
  }
  const resolvable = await unresolvedUnknownCorpusProjectionAppendPageQuery(
    tx,
    { ...options, indexId: candidate, limit: 1 },
  );
  return resolvable.length > 0
    ? candidate
    : await firstUnresolvedUnknownIndexAfter(tx, {
        ...options,
        after: candidate,
      });
};

/**
 * Ingest revisions of one index whose request never answered, whose barrier
 * has passed and whose cleanup is not due yet: what one census may resolve
 * (`resolveUnknownCorpusProjectionAppendsTx`), oldest barrier first. The
 * index is the first in index order after `afterIndexId` that holds such a
 * revision (`firstUnresolvedUnknownIndexAfter`), wrapping to the first, so passes rotate over the indexes in scope
 * like the proof pass. Plain reads: the resolving transaction re-checks each
 * revision under its lock.
 */
export const readUnresolvedUnknownCorpusProjectionAppendsTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  {
    family,
    generation,
    scope = CORPUS_PROJECTION_GENERATION_SCOPE,
    afterIndexId,
    limit: requestedLimit,
    testNow,
  }: CorpusProjectionAppendScopedWorkOptions<Family> & {
    generation: string;
    /** The index the previous pass took; this pass takes the next one. */
    afterIndexId: string | null;
    limit: number;
    testNow?: Date | undefined;
  },
): Promise<UnresolvedUnknownCorpusProjectionAppends | null> => {
  const limit = validateBatchSize(requestedLimit);
  const manifest = requireCorpusIndexManifest(family, generation);
  // A `query_only` generation keeps the delete (`corpusProjectionWithdrawalIsSafe`).
  if (!corpusProjectionWithdrawalIsSafe(manifest)) {
    return null;
  }
  const censusStart = new CorpusProjectionCensusStart(
    CENSUS_START_CONSTRUCTION,
    testNow ?? (await readPostgresClock(tx)),
  );
  const options = {
    family,
    generation,
    scopedEntityIds: entityIdsForCorpusProjectionWorkScope(scope),
    now: censusStart.at,
  };
  const scopedIndexId = indexIdForCorpusProjectionWorkScope(scope, manifest);
  const firstIndexAfter = async (after: string | null) =>
    await firstUnresolvedUnknownIndexAfter(tx, {
      ...options,
      scopedIndexId,
      after,
    });
  const next =
    (await firstIndexAfter(afterIndexId)) ??
    (afterIndexId === null ? undefined : await firstIndexAfter(null));
  if (next === undefined) {
    return null;
  }
  const rows = await unresolvedUnknownCorpusProjectionAppendPageQuery(tx, {
    ...options,
    indexId: next,
    limit,
  });
  return {
    indexId: next,
    revisions: rows.map(({ revision }) => revision),
    censusStart,
  };
};

type UnresolvedUnknownScope<Family extends CorpusFamily> =
  CorpusProjectionAppendScopedWorkOptions<Family> & {
    generation: string;
    testNow?: Date | undefined;
  };

/**
 * Every index in scope holding an unresolved unknown ingest revision, in
 * index order: one descent of the unknown-ingest index and one page probe per
 * index holding any (`firstUnresolvedUnknownIndexAfter`). None
 * in a generation where withdrawal is unsafe: there they keep their delete.
 */
export const readUnresolvedUnknownCorpusProjectionIndexIdsTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  {
    family,
    generation,
    scope = CORPUS_PROJECTION_GENERATION_SCOPE,
    testNow,
  }: UnresolvedUnknownScope<Family>,
): Promise<string[]> => {
  const manifest = requireCorpusIndexManifest(family, generation);
  if (!corpusProjectionWithdrawalIsSafe(manifest)) {
    return [];
  }
  const options = {
    family,
    generation,
    scopedEntityIds: entityIdsForCorpusProjectionWorkScope(scope),
    now: testNow ?? (await readPostgresClock(tx)),
    scopedIndexId: indexIdForCorpusProjectionWorkScope(scope, manifest),
  };
  const walk = async (
    after: string | null,
    found: readonly string[],
  ): Promise<string[]> => {
    const next = await firstUnresolvedUnknownIndexAfter(tx, {
      ...options,
      after,
    });
    return next === undefined ? [...found] : await walk(next, [...found, next]);
  };
  return await walk(null, []);
};

/**
 * One page of one index's unresolved unknown ingest revisions, cleanup
 * soonest first, with the instant the read started: what one census may
 * resolve (`resolveUnknownCorpusProjectionAppendsTx`).
 */
export const readUnresolvedUnknownCorpusProjectionAppendPageTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  {
    family,
    generation,
    scope = CORPUS_PROJECTION_GENERATION_SCOPE,
    indexId,
    limit,
    testNow,
  }: UnresolvedUnknownScope<Family> & { indexId: string; limit: number },
): Promise<Omit<UnresolvedUnknownCorpusProjectionAppends, "indexId">> => {
  const censusStart = new CorpusProjectionCensusStart(
    CENSUS_START_CONSTRUCTION,
    testNow ?? (await readPostgresClock(tx)),
  );
  const rows = await unresolvedUnknownCorpusProjectionAppendPageQuery(tx, {
    family,
    generation,
    scopedEntityIds: entityIdsForCorpusProjectionWorkScope(scope),
    now: censusStart.at,
    indexId,
    limit: validateBatchSize(limit),
  });
  return { revisions: rows.map(({ revision }) => revision), censusStart };
};

const WITHDRAWN_UNKNOWN_APPEND_MESSAGE =
  "projection append with an unknown outcome was absent once the engine had published past it";

/**
 * What one census did to an unresolved unknown revision.
 *
 * - `withdrawn`: absent in a census taken after the engine's positions
 *   proved every acceptance before its barrier final; no delete is owed,
 *   and the absent census keeps watching it.
 * - `cleanup_due`: the census found some of it, so it is cleaned up now
 *   instead of at its scheduled instant.
 * - `waiting`: absent without that proof; a later census decides, or its
 *   cleanup comes when due.
 * - `superseded`: a cleanup claim or another census acted on it first.
 */
export type UnknownCorpusProjectionAppendResolution = {
  intentId: ProjectionIntentId;
  status: "withdrawn" | "cleanup_due" | "waiting" | "superseded";
};

type ResolveUnknownCorpusProjectionAppendsOptions = {
  indexId: string;
  /** Each censused revision with the documents the census found. */
  counts: readonly { revision: ProjectionIntentId; documentCount: number }[];
  censusStart: CorpusProjectionCensusStart;
  /** The engine's positions, observed before the census. */
  publication: CorpusProjectionPublication;
  testNow?: Date | undefined;
};

/**
 * Resolve unknown ingest revisions by one exact census of them. An empty
 * count withdraws a revision only when the publication evidence, observed
 * before the census, covers its barrier: the request was accepted, if at
 * all, before its budget ran out, and the barrier is later still. Any count
 * brings its cleanup forward. Each transition is a compare-and-set on the revision still being
 * unresolved, under its lock, so a cleanup claim that took it first wins.
 */
export const resolveUnknownCorpusProjectionAppendsTx = async (
  tx: Transaction,
  {
    indexId,
    counts,
    censusStart,
    publication,
    testNow,
  }: ResolveUnknownCorpusProjectionAppendsOptions,
): Promise<UnknownCorpusProjectionAppendResolution[]> => {
  const intentIds = counts.map(({ revision }) => revision);
  validateAcceptedBatch(intentIds);
  const identity = (
    await tx
      .select({
        family: corpusIndexProjectionIntents.family,
        generation: corpusIndexProjectionIntents.generation,
      })
      .from(corpusIndexProjectionIntents)
      .where(inArray(corpusIndexProjectionIntents.id, intentIds))
      .limit(1)
  ).at(0);
  if (identity === undefined) {
    return intentIds.map((intentId) => ({ intentId, status: "superseded" }));
  }
  await lockCorpusIndexProjectionMutationsTx(tx, [identity]);
  await lockRegisteredCorpusProjectionManifestForMutation(
    tx,
    identity.family,
    identity.generation,
  );
  await lockCorpusProjectionIntentsById(tx, intentIds);
  const transitionAt = testNow ?? (await readPostgresClock(tx));
  const rows = new Map(
    (
      await tx
        .select({
          id: corpusIndexProjectionIntents.id,
          appendPublishBarrierAt:
            corpusIndexProjectionIntents.appendPublishBarrierAt,
        })
        .from(corpusIndexProjectionIntents)
        .where(
          and(
            inArray(corpusIndexProjectionIntents.id, intentIds),
            eq(corpusIndexProjectionIntents.family, identity.family),
            eq(corpusIndexProjectionIntents.generation, identity.generation),
            eq(corpusIndexProjectionIntents.indexId, indexId),
            unresolvedUnknownIngestRevision(censusStart.at),
          ),
        )
    ).map((row) => [row.id, row]),
  );
  const decided = counts.map(
    ({ revision, documentCount }): UnknownCorpusProjectionAppendResolution => {
      const row = rows.get(revision);
      if (row === undefined) {
        return { intentId: revision, status: "superseded" };
      }
      if (documentCount > 0) {
        return { intentId: revision, status: "cleanup_due" };
      }
      const barrier =
        row.appendPublishBarrierAt ??
        panic(`Unresolved unknown revision has no barrier: ${revision}`);
      return publication.type === "published_through" &&
        publication.through.indexId === indexId &&
        publication.through.covers(barrier)
        ? { intentId: revision, status: "withdrawn" }
        : { intentId: revision, status: "waiting" };
    },
  );
  const withStatus = (
    status: UnknownCorpusProjectionAppendResolution["status"],
  ) =>
    decided.flatMap((decision) =>
      decision.status === status ? [decision.intentId] : [],
    );
  const withdrawn = withStatus("withdrawn");
  if (withdrawn.length > 0) {
    await transitionBatch({
      tx,
      spec: CORPUS_INDEX_INTENT_LIFECYCLE,
      ids: withdrawn,
      options: {
        from: [CLEANUP_PENDING_STATUS],
        to: WITHDRAWN_STATUS,
        set: {
          cleanupNotBefore: null,
          lastError: WITHDRAWN_UNKNOWN_APPEND_MESSAGE,
          updatedAt: transitionAt,
        },
      },
      recordTransitionAuditEvent: unauditedProjectionMove,
    });
  }
  // Found present: its cleanup is brought forward, in the same status.
  const due = withStatus("cleanup_due");
  if (due.length > 0) {
    await transitionBatch({
      tx,
      spec: CORPUS_INDEX_INTENT_LIFECYCLE,
      ids: due,
      options: {
        from: [CLEANUP_PENDING_STATUS],
        to: CLEANUP_PENDING_STATUS,
        set: { cleanupNotBefore: transitionAt, updatedAt: transitionAt },
      },
      recordTransitionAuditEvent: unauditedProjectionMove,
    });
  }
  return decided;
};

/**
 * Committed revisions in scope a census may decide now, of one index or of
 * any: past their barrier, or, for an ingest revision, accepted before the
 * instant through which the engine has published its index (`through`). The
 * one predicate every provable read takes.
 */
const provableCorpusProjectionAppends = <Family extends CorpusFamily>(
  {
    family,
    generation,
    scope = CORPUS_PROJECTION_GENERATION_SCOPE,
    testNow,
  }: ProvableScope<Family>,
  indexId: string | null,
  through: CorpusProjectionPublishedThrough | null = null,
): SQL | undefined => {
  const manifest = requireCorpusIndexManifest(family, generation);
  const scopedEntityIds = entityIdsForCorpusProjectionWorkScope(scope);
  const scopedIndexId = indexIdForCorpusProjectionWorkScope(scope, manifest);
  if (scopedIndexId !== null && indexId !== null && indexId !== scopedIndexId) {
    return panic(`Index ${indexId} is outside the route scope`);
  }
  if (through !== null && through.indexId !== indexId) {
    return panic(
      `Publication evidence of ${through.indexId} read for ${String(indexId)}`,
    );
  }
  const now = testNow ?? sql<Date>`clock_timestamp()`;
  const index = indexId ?? scopedIndexId;
  return and(
    eq(corpusIndexProjectionIntents.family, family),
    eq(corpusIndexProjectionIntents.generation, generation),
    index === null
      ? undefined
      : eq(corpusIndexProjectionIntents.indexId, index),
    scopedEntityIds === null
      ? undefined
      : inArray(corpusIndexProjectionIntents.entityId, scopedEntityIds),
    lifecycleIs(corpusIndexProjectionIntents.status, "append_committed"),
    or(
      sql`${corpusIndexProjectionIntents.appendPublishBarrierAt} <= ${now}::timestamptz`,
      through === null
        ? undefined
        : and(
            lifecycleIs(
              corpusIndexProjectionIntents.appendDelivery,
              "ingest_api",
            ),
            sql`${corpusIndexProjectionIntents.appendCommittedAt} < ${through.token}::timestamptz`,
          ),
    ),
  );
};

type ReadProvableCorpusProjectionAppendPageOptions<
  Family extends CorpusFamily,
> = ProvableScope<Family> & {
  indexId: string;
  /** What the engine's shard positions said about this index, read before. */
  publication: CorpusProjectionPublication;
  /**
   * The last revision the previous page of the same walk read, or null for
   * the first page. The walk is keyset-ordered by barrier, then id; the
   * boundary is resolved by id inside the statement, so its microsecond
   * barrier never leaves the database. A barrier is immutable once stored.
   */
  afterRevision: ProjectionIntentId | null;
  limit: number;
};

/**
 * One page of one index's committed revisions past their barrier, oldest
 * barrier first, with the document count each append wrote. Plain reads: the
 * proof transaction re-checks each revision under its locks. A walk that pages
 * on past the revisions still awaiting publication reaches every provable one
 * behind them, instead of censusing the same unpublished head again.
 */
export const readProvableCorpusProjectionAppendPageTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  {
    indexId,
    publication,
    afterRevision,
    limit: requestedLimit,
    ...scope
  }: ReadProvableCorpusProjectionAppendPageOptions<Family>,
): Promise<ProvableCorpusProjectionAppends> => {
  const limit = validateBatchSize(requestedLimit);
  const censusStart = new CorpusProjectionCensusStart(
    CENSUS_START_CONSTRUCTION,
    scope.testNow ?? (await readPostgresClock(tx)),
  );
  const boundary = sql`(
    SELECT boundary.append_publish_barrier_at, boundary.id
    FROM ${corpusIndexProjectionIntents} boundary
    WHERE boundary.id = ${afterRevision}::uuid
  )`;
  const rows = await tx
    .select({
      revision: corpusIndexProjectionIntents.id,
      documentCount: corpusIndexProjectionIntents.expectedDocumentCount,
    })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        provableCorpusProjectionAppends(
          scope,
          indexId,
          publication.type === "published_through" ? publication.through : null,
        ),
        afterRevision === null
          ? undefined
          : sql`(${corpusIndexProjectionIntents.appendPublishBarrierAt}, ${corpusIndexProjectionIntents.id}) > ${boundary}`,
      ),
    )
    .orderBy(
      asc(corpusIndexProjectionIntents.appendPublishBarrierAt),
      asc(corpusIndexProjectionIntents.id),
    )
    .limit(limit);
  return {
    indexId,
    revisions: rows.map(({ revision, documentCount }) => ({
      revision,
      documentCount:
        documentCount ??
        panic(`Committed projection intent has no document count: ${revision}`),
    })),
    censusStart,
  };
};

/**
 * Whether an index holds a committed revision in scope, whatever its barrier.
 * Exported so the plan guard explains the exact statement a drain issues: a
 * probe of the partial index on committed revisions, not a scan of them.
 */
export const corpusProjectionCommittedOnIndexQuery = (
  tx: Transaction,
  {
    family,
    generation,
    indexId,
    entityIds,
  }: {
    family: CorpusFamily;
    generation: string;
    indexId: string;
    entityIds: readonly string[] | null;
  },
) =>
  tx
    .select({ indexId: corpusIndexProjectionIntents.indexId })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.family, family),
        eq(corpusIndexProjectionIntents.generation, generation),
        eq(corpusIndexProjectionIntents.indexId, indexId),
        entityIds === null
          ? undefined
          : inArray(corpusIndexProjectionIntents.entityId, [...entityIds]),
        lifecycleIs(corpusIndexProjectionIntents.status, "append_committed"),
      ),
    )
    .limit(1);

/**
 * The first index after `after`, in index order, that holds a committed
 * revision of a generation: one probe of the ordered partial index per call,
 * so a walk over a generation's indexes costs one read per index that has
 * any (`corpus-index-projection-committed-index-plan.db.test.ts`).
 */
export const corpusProjectionNextCommittedIndexQuery = (
  tx: Transaction,
  {
    family,
    generation,
    after,
  }: { family: CorpusFamily; generation: string; after: string | null },
) =>
  tx
    .select({ indexId: corpusIndexProjectionIntents.indexId })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.family, family),
        eq(corpusIndexProjectionIntents.generation, generation),
        lifecycleIs(corpusIndexProjectionIntents.status, "append_committed"),
        after === null
          ? undefined
          : gt(corpusIndexProjectionIntents.indexId, after),
      ),
    )
    .orderBy(asc(corpusIndexProjectionIntents.indexId))
    .limit(1);

const nextCommittedIndexTx = async <Family extends CorpusFamily>(
  tx: Transaction,
  scope: ProvableScope<Family>,
  after: string | null,
): Promise<string | undefined> =>
  (
    await corpusProjectionNextCommittedIndexQuery(tx, {
      family: scope.family,
      generation: scope.generation,
      after,
    })
  ).at(0)?.indexId;

/**
 * The indexes in scope that hold a committed revision, whatever its barrier:
 * a route scope probes its one index, a subject scope its bounded entities,
 * and a generation scope walks the indexes in order one probe at a time.
 */
export const readCommittedCorpusProjectionIndexIdsTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  scope: ProvableScope<Family>,
): Promise<string[]> => {
  const manifest = requireCorpusIndexManifest(scope.family, scope.generation);
  const routeScope = scope.scope ?? CORPUS_PROJECTION_GENERATION_SCOPE;
  const routeIndexId = indexIdForCorpusProjectionWorkScope(
    routeScope,
    manifest,
  );
  if (routeIndexId !== null) {
    const held = await corpusProjectionCommittedOnIndexQuery(tx, {
      family: scope.family,
      generation: scope.generation,
      indexId: routeIndexId,
      entityIds: null,
    });
    return held.length === 0 ? [] : [routeIndexId];
  }
  const entityIds = entityIdsForCorpusProjectionWorkScope(routeScope);
  if (entityIds !== null) {
    // At most the work scope's bound of entities, so a bounded set.
    const rows = await tx
      .selectDistinct({ indexId: corpusIndexProjectionIntents.indexId })
      .from(corpusIndexProjectionIntents)
      .where(
        and(
          eq(corpusIndexProjectionIntents.family, scope.family),
          eq(corpusIndexProjectionIntents.generation, scope.generation),
          inArray(corpusIndexProjectionIntents.entityId, entityIds),
          lifecycleIs(corpusIndexProjectionIntents.status, "append_committed"),
        ),
      )
      .orderBy(asc(corpusIndexProjectionIntents.indexId))
      .limit(entityIds.length);
    return rows.map(({ indexId }) => indexId);
  }
  const walk = async (
    after: string | null,
    found: readonly string[],
  ): Promise<string[]> => {
    const next = await nextCommittedIndexTx(tx, scope, after);
    return next === undefined ? [...found] : await walk(next, [...found, next]);
  };
  return await walk(null, []);
};

type ReadProvableCorpusProjectionAppendsOptions<Family extends CorpusFamily> =
  ProvableScope<Family> & {
    /** The index the previous pass took; this pass takes the next one. */
    afterIndexId: string | null;
    limit: number;
  };

/**
 * The committed revisions of one index whose publish barrier has passed,
 * oldest barrier first: the first page of the first index in index order
 * after `afterIndexId` that holds such a revision, wrapping to the first, so
 * passes rotate over the indexes in scope and one whose census keeps failing
 * cannot hold the others back.
 */
export const readProvableCorpusProjectionAppendsTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  {
    afterIndexId,
    limit,
    ...scope
  }: ReadProvableCorpusProjectionAppendsOptions<Family>,
): Promise<ProvableCorpusProjectionAppends | null> => {
  const firstIndexAfter = async (after: string | null) =>
    (
      await tx
        .select({ indexId: corpusIndexProjectionIntents.indexId })
        .from(corpusIndexProjectionIntents)
        .where(
          and(
            provableCorpusProjectionAppends(scope, null),
            after === null
              ? undefined
              : gt(corpusIndexProjectionIntents.indexId, after),
          ),
        )
        .orderBy(asc(corpusIndexProjectionIntents.indexId))
        .limit(1)
    ).at(0)?.indexId;
  const indexId =
    (await firstIndexAfter(afterIndexId)) ??
    (afterIndexId === null ? undefined : await firstIndexAfter(null));
  if (indexId === undefined) {
    return null;
  }
  return await readProvableCorpusProjectionAppendPageTx(tx, {
    ...scope,
    indexId,
    publication: CORPUS_PROJECTION_PUBLICATION_UNOBSERVED,
    afterRevision: null,
    limit,
  });
};

type ReadCommittedCorpusProjectionRevisionsOptions = {
  family: CorpusFamily;
  generation: string;
  indexId: string;
  /** The revisions a caller wrote and wants decided, at most one census. */
  revisions: readonly ProjectionIntentId[];
  testNow?: Date | undefined;
};

export type CommittedCorpusProjectionRevisions = {
  /** Committed and past their barrier: what one census may decide now. */
  provable: { revision: ProjectionIntentId; documentCount: number }[];
  /** Committed, with a barrier still ahead. */
  unpublished: ProjectionIntentId[];
  /** No longer committed: decided, erased or recovered by another actor. */
  settled: ProjectionIntentId[];
  /** Read before the revisions, so before any census of them. */
  censusStart: CorpusProjectionCensusStart;
};

/**
 * The state of revisions a caller names, for a proof of exactly those: the
 * offline build proves the revisions it delivered rather than whichever the
 * index's oldest barriers name. Plain reads, like the proof cycle's: the
 * proof transaction re-checks each revision under its locks.
 */
export const readCommittedCorpusProjectionRevisionsTx = async (
  tx: Transaction,
  {
    family,
    generation,
    indexId,
    revisions,
    testNow,
  }: ReadCommittedCorpusProjectionRevisionsOptions,
): Promise<CommittedCorpusProjectionRevisions> => {
  if (
    revisions.length === 0 ||
    revisions.length > CORPUS_PROJECTION_DELETE_MAX_REVISIONS ||
    new Set(revisions).size !== revisions.length
  ) {
    return panic(
      `A committed revision read must name 1 to ${CORPUS_PROJECTION_DELETE_MAX_REVISIONS} unique revisions`,
    );
  }
  const censusStart = new CorpusProjectionCensusStart(
    CENSUS_START_CONSTRUCTION,
    testNow ?? (await readPostgresClock(tx)),
  );
  const rows = await tx
    .select({
      revision: corpusIndexProjectionIntents.id,
      documentCount: corpusIndexProjectionIntents.expectedDocumentCount,
      published: sql<boolean>`${corpusIndexProjectionIntents.appendPublishBarrierAt} <= ${censusStart.at}::timestamptz`,
    })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        inArray(corpusIndexProjectionIntents.id, [...revisions]),
        eq(corpusIndexProjectionIntents.family, family),
        eq(corpusIndexProjectionIntents.generation, generation),
        eq(corpusIndexProjectionIntents.indexId, indexId),
        lifecycleIs(corpusIndexProjectionIntents.status, "append_committed"),
      ),
    )
    .orderBy(asc(corpusIndexProjectionIntents.id))
    .limit(revisions.length);
  const committed = new Set(rows.map(({ revision }) => revision));
  return {
    provable: rows
      .filter(({ published }) => published)
      .map(({ revision, documentCount }) => ({
        revision,
        documentCount:
          documentCount ??
          panic(
            `Committed projection intent has no document count: ${revision}`,
          ),
      })),
    unpublished: rows
      .filter(({ published }) => !published)
      .map(({ revision }) => revision),
    settled: revisions.filter((revision) => !committed.has(revision)),
    censusStart,
  };
};

type ProofTransition = Exclude<ProofDecision, { type: "settled" }>;

type WriteCorpusProjectionProofTransitionsOptions = {
  manifest: CorpusIndexManifest;
  transitions: readonly ProofTransition[];
  transitionAt: Date;
  /** The states the proof locked, as they were before it. */
  states: ProjectionRowsByIntent["states"];
  /**
   * Every revision the proof locked after its states: the ones those states
   * name, and the accepted ones (one of which a state may name if another
   * proof applied it first).
   */
  namedRevisions: LockedAcceptedProjectionRows["namedRevisions"];
};

const STALE_PROOF_MESSAGE =
  "projection desired state changed while its append awaited proof";

/**
 * Write every revision one proof decided, in one statement: a proven revision
 * becomes applied, a stale or unproven one goes to cleanup behind the
 * barrier it stored, and so does each copy an applied revision replaces
 * (`replacedRevisions`). Then the authoritative state of each applied entity and
 * the retry of each unproven one, under the charge its timing decides; the
 * retry writes a new revision, so a late publication of the old one is a
 * survivor cleanup deletes. The caller holds the state and
 * intent locks and checked every desired state.
 */
const writeCorpusProjectionProofTransitionsTx = async (
  tx: Transaction,
  {
    manifest,
    transitions,
    transitionAt,
    states,
    namedRevisions,
  }: WriteCorpusProjectionProofTransitionsOptions,
): Promise<void> => {
  // audit: skip - proof bookkeeping on the derived public corpus projection
  const retired = replacedRevisions({
    manifest,
    transitions,
    states,
    namedRevisions,
  });
  const byIntent = (
    value: (transition: ProofTransition) => SQL | null,
    replaced: SQL | null,
    fallback: SQL,
  ) =>
    sqlCaseFragment({
      operand: sql`${corpusIndexProjectionIntents.id}`,
      branches: [
        ...transitions.flatMap((transition) => {
          const branch = value(transition);
          return branch === null
            ? []
            : [sql`WHEN ${transition.intent.id}::uuid THEN ${branch}`];
        }),
        ...(replaced === null
          ? []
          : retired.map((id) => sql`WHEN ${id}::uuid THEN ${replaced}`)),
      ],
      fallback,
    });
  const { cleanupNotBefore, appendPublishBarrierAt } =
    corpusProjectionAcceptedAppendCleanupFence(manifest, transitionAt);
  const statusOf = (kind: ProofTransition["type"]): CorpusIndexIntentStatus => {
    switch (kind) {
      case "apply":
        return APPLIED_STATUS;
      case "withdraw":
        return WITHDRAWN_STATUS;
      case "stale":
      case "unproven":
        return CLEANUP_PENDING_STATUS;
      default:
        kind satisfies never;
        return panic(`Unhandled proof transition: ${String(kind)}`);
    }
  };
  const written = await tx
    .update(corpusIndexProjectionIntents)
    .set({
      status: byIntent(
        ({ type }) => sql`${statusOf(type)}`,
        sql`${CLEANUP_PENDING_STATUS}`,
        sql`${corpusIndexProjectionIntents.status}`,
      ),
      appliedAt: byIntent(
        ({ type }) => (type === "apply" ? sql`${transitionAt}` : null),
        null,
        sql`${corpusIndexProjectionIntents.appliedAt}`,
      ),
      cleanupNotBefore: byIntent(
        ({ type }) =>
          statusOf(type) === CLEANUP_PENDING_STATUS ? cleanupNotBefore : null,
        corpusProjectionReplacedCopyCleanupNotBefore(cleanupNotBefore),
        sql`${corpusIndexProjectionIntents.cleanupNotBefore}`,
      ),
      // A replaced copy's barrier, if it never recorded one: every proof
      // transition already carries the barrier its acceptance stored.
      appendPublishBarrierAt: byIntent(
        () => null,
        appendPublishBarrierAt,
        sql`${corpusIndexProjectionIntents.appendPublishBarrierAt}`,
      ),
      lastError: byIntent(
        (transition) => {
          switch (transition.type) {
            case "apply":
              return null;
            case "stale":
              return sql`${STALE_PROOF_MESSAGE}`;
            case "unproven":
            case "withdraw":
              return sql`${transition.message}`;
            default:
              transition satisfies never;
              return panic(`Unhandled proof transition: ${String(transition)}`);
          }
        },
        sql`${REPLACED_REVISION_MESSAGE}`,
        sql`${corpusIndexProjectionIntents.lastError}`,
      ),
      updatedAt: transitionAt,
    })
    .where(
      or(
        and(
          inArray(
            corpusIndexProjectionIntents.id,
            transitions.map(({ intent }) => intent.id),
          ),
          lifecycleIs(corpusIndexProjectionIntents.status, "append_committed"),
        ),
        retired.length === 0
          ? undefined
          : and(
              inArray(corpusIndexProjectionIntents.id, retired),
              lifecycleIs(corpusIndexProjectionIntents.status, APPLIED_STATUS),
            ),
      ),
    )
    .returning({ id: corpusIndexProjectionIntents.id });
  if (written.length !== transitions.length + retired.length) {
    panic(
      `Projection proof wrote ${written.length} of ${transitions.length + retired.length} locked revisions`,
    );
  }
  const applied = transitions.flatMap(({ type, intent }) =>
    type === "apply" ? [intent.id] : [],
  );
  if (applied.length > 0) {
    const appliedStates = await tx
      .update(corpusIndexProjectionStates)
      .set({
        appliedAction: "upsert",
        appliedEpoch: sql`${corpusIndexProjectionIntents.epoch}`,
        appliedRevision: sql`${corpusIndexProjectionIntents.id}`,
        appliedFingerprint: sql`${corpusIndexProjectionIntents.fingerprint}`,
        appliedIndexId: sql`${corpusIndexProjectionIntents.indexId}`,
        appliedAt: transitionAt,
        workStatus: "eligible",
        retryNotBefore: null,
        failureAttempts: 0,
        noProgressAttempts: 0,
        appendMode: "batchable",
        appendRequestCap: CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL,
        lastFailureKind: null,
        lastFailureMessage: null,
        updatedAt: transitionAt,
      })
      .from(corpusIndexProjectionIntents)
      .where(
        and(
          inArray(corpusIndexProjectionIntents.id, applied),
          eq(
            corpusIndexProjectionStates.family,
            corpusIndexProjectionIntents.family,
          ),
          eq(
            corpusIndexProjectionStates.generation,
            corpusIndexProjectionIntents.generation,
          ),
          eq(
            corpusIndexProjectionStates.entityId,
            corpusIndexProjectionIntents.entityId,
          ),
          lifecycleIs(corpusIndexProjectionStates.desiredAction, "upsert"),
          eq(
            corpusIndexProjectionStates.desiredEpoch,
            corpusIndexProjectionIntents.epoch,
          ),
          eq(
            corpusIndexProjectionStates.desiredFingerprint,
            corpusIndexProjectionIntents.fingerprint,
          ),
          eq(
            corpusIndexProjectionStates.desiredIndexId,
            corpusIndexProjectionIntents.indexId,
          ),
        ),
      )
      .returning({ entityId: corpusIndexProjectionStates.entityId });
    if (appliedStates.length !== applied.length) {
      panic(
        `Projection proof CAS applied ${appliedStates.length} of ${applied.length} locked states`,
      );
    }
  }
  await chargeGivenUpRevisionsTx(tx, { transitions, transitionAt });
};

const REPLACED_REVISION_MESSAGE =
  "projection revision replaced by a newer applied revision";

/**
 * The copies an applied proof replaces: in a generation whose hits carry
 * their revision, each applied entity's previously named revision, still
 * `applied`. The proof sends them to cleanup in the statement that applies
 * their replacements, and names the replacements in the same transaction:
 * readers are given the named copy only, so before it they read the old one
 * and after it the new one, never neither and never both. The delete names
 * only the old revision (`corpusProjectionRevisionsQuery`), behind the same
 * fence as any cleanup of an accepted append and no sooner than a search that
 * began before the proof can still read the old copy
 * (`corpusProjectionReplacedCopyCleanupNotBefore`). A `query_only` generation
 * appends a replacement only once the named copy settled, so it has none.
 */
const replacedRevisions = ({
  manifest,
  transitions,
  states,
  namedRevisions,
}: Pick<
  WriteCorpusProjectionProofTransitionsOptions,
  "manifest" | "transitions" | "states" | "namedRevisions"
>): ProjectionIntentId[] => {
  switch (corpusIndexRevisionRetrieval(manifest).type) {
    case "query_only":
      return [];
    case "stored":
      return transitions.flatMap(({ type, intent }) => {
        if (type !== "apply") {
          return [];
        }
        const named = states.get(intent.entityId)?.appliedRevision ?? null;
        return named !== null &&
          named !== intent.id &&
          namedRevisions.get(named)?.status === APPLIED_STATUS
          ? [named]
          : [];
      });
    default:
      return panic("Unhandled revision retrieval");
  }
};

type ChargedProofTransition = {
  intent: ProofTransition["intent"];
  charge: AppendFailureCharge;
  message: string;
};

/**
 * Schedule the retry of each entity whose revision this proof retired or
 * withdrew while the entity still wants it, under the charge its decision
 * carries; one withdrawn for an entity that moved on has nothing to retry.
 * The retry writes a new revision, so a late publication of the old one is a
 * survivor cleanup deletes.
 */
const chargeGivenUpRevisionsTx = async (
  tx: Transaction,
  {
    transitions,
    transitionAt,
  }: Pick<
    WriteCorpusProjectionProofTransitionsOptions,
    "transitions" | "transitionAt"
  >,
): Promise<void> => {
  // audit: skip - proof bookkeeping on the derived public corpus projection
  const unproven = transitions.flatMap(
    (transition): ChargedProofTransition[] => {
      switch (transition.type) {
        case "unproven":
          return [transition];
        case "withdraw":
          return transition.charge === null
            ? []
            : [{ ...transition, charge: transition.charge }];
        case "apply":
        case "stale":
          return [];
        default:
          transition satisfies never;
          return panic(`Unhandled proof transition: ${String(transition)}`);
      }
    },
  );
  if (unproven.length === 0) {
    return;
  }
  const byEntity = (
    value: (charge: AppendFailureCharge) => string | number | Date | null,
    cast: string,
  ) =>
    sqlCaseFragment({
      operand: sql`${corpusIndexProjectionStates.entityId}`,
      branches: unproven.map(
        ({ intent, charge }) =>
          sql`WHEN ${intent.entityId}::uuid THEN ${value(charge)}${sql.raw(`::${cast}`)}`,
      ),
      fallback: sql`NULL`,
    });
  const { family, generation } =
    unproven.at(0)?.intent ?? panic("No unproven projection appends");
  const charged = await tx
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: byEntity(({ workStatus }) => workStatus, "text"),
      retryNotBefore: byEntity(
        ({ retryNotBefore }) => retryNotBefore,
        "timestamptz",
      ),
      failureAttempts: byEntity(
        ({ failureAttempts }) => failureAttempts,
        "integer",
      ),
      appendMode: "batchable",
      appendRequestCap: byEntity(
        ({ appendRequestCap }) => appendRequestCap,
        "integer",
      ),
      lastFailureKind: byEntity(({ kind }) => kind, "text"),
      lastFailureMessage: sqlCaseFragment({
        operand: sql`${corpusIndexProjectionStates.entityId}`,
        branches: unproven.map(
          ({ intent, message }) =>
            sql`WHEN ${intent.entityId}::uuid THEN ${message.slice(0, 2048)}`,
        ),
        fallback: sql`${corpusIndexProjectionStates.lastFailureMessage}`,
      }),
      updatedAt: transitionAt,
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        inArray(
          corpusIndexProjectionStates.entityId,
          unproven.map(({ intent }) => intent.entityId),
        ),
      ),
    )
    .returning({ entityId: corpusIndexProjectionStates.entityId });
  if (charged.length !== unproven.length) {
    panic(
      `Unproven projection charge matched ${charged.length} of ${unproven.length} states`,
    );
  }
};

/** Why a run gave back a reservation it took and did not start. */
const CORPUS_PROJECTION_HAND_BACK_REASONS = [
  // The cycle left before it started the reservation, a throw included.
  "cycle_exit",
  // The reservation's block did not fit the request the run was building.
  "overflow",
  // The run's start window closed before the reservation started.
  "start_window",
  // The reservation's lease ran out before it started.
  "lease_expired",
  // The run stopped with the reservation built but not yet sent.
  "run_stopped",
] as const;
export type CorpusProjectionHandBackReason =
  (typeof CORPUS_PROJECTION_HAND_BACK_REASONS)[number];

/**
 * What a cancel does to the state it leaves behind. Every cancel names one,
 * so none leaves work that made no progress runnable at once:
 * - `superseded`: the state moved past the reservation. Where it did not, the
 *   state still wants the revision: it is backed off as a hand-back is, and
 *   counted `notSuperseded`;
 * - `handed_back`: the run took the work and did not start it. The state
 *   waits an uncharged backoff that doubles with each pass in a row without
 *   progress (`noProgressAttempts`), and never quarantines.
 */
export type CorpusProjectionCancelDisposition =
  | { type: "superseded"; message: string }
  | {
      type: "handed_back";
      reason: CorpusProjectionHandBackReason;
      message: string;
    };

/** The first hand-back backoff; each later one in a row doubles it. */
export const CORPUS_PROJECTION_HAND_BACK_BACKOFF_BASE_MS = 5000;

/**
 * The one move a settlement makes on a state that still wants its cancelled
 * revision: it waits a retry, uncharged.
 */
const CORPUS_PROJECTION_HAND_BACK_MOVES = defineScopedTransitions({
  table: corpusIndexProjectionStates,
  key: "entityId",
  scope: ["family", "generation"],
  stateColumn: "workStatus",
  edges: {
    eligible: ["retry_scheduled"],
    retry_scheduled: ["retry_scheduled"],
    repair_scheduled: [],
    blocked: [],
  },
  initial: ["eligible"],
});

type SettleCorpusProjectionReservationsOptions = {
  /** Reservations of one generation, at most one store batch. */
  leases: readonly Pick<
    CorpusProjectionIntentLease,
    "intentId" | "leaseToken" | "family" | "generation" | "entityId"
  >[];
  disposition: CorpusProjectionCancelDisposition;
  testNow?: Date | undefined;
};

export type CorpusProjectionSettledReservations = {
  cancelled: number;
  leaseLost: number;
  /** States that still wanted their cancelled revision, now backed off. */
  backedOff: number;
  /** Of those, the ones a `superseded` cancel found had not moved. */
  notSuperseded: number;
};

/**
 * Back off each state that still wants a revision a cancel just ended: it
 * made no progress, so it waits a doubling, uncharged backoff before the
 * queue offers it again. `states` are the cancelled revisions' states, read
 * under their row locks before the cancel. Returns how many it backed off.
 */
export const backOffUnprogressedCorpusProjectionStatesTx = async (
  tx: Transaction,
  {
    family,
    generation,
    states,
    cancelled,
    disposition,
    transitionAt,
  }: {
    family: CorpusFamily;
    generation: string;
    states: Awaited<ReturnType<typeof lockCorpusProjectionSettlementStates>>;
    cancelled: readonly {
      entityId: string;
      epoch: bigint;
      fingerprint: string;
      indexId: string;
    }[];
    disposition: CorpusProjectionCancelDisposition;
    transitionAt: Date;
  },
): Promise<number> => {
  const stateOf = new Map(states.map((state) => [state.entityId, state]));
  // A state that still wants a revision this cancel ended made no progress:
  // it waits a doubling backoff before the queue offers it again.
  const backoffs = cancelled.flatMap((intent) => {
    const state = stateOf.get(intent.entityId);
    if (
      state === undefined ||
      state.namesStalledCopy ||
      (state.workStatus !== "eligible" &&
        state.workStatus !== "retry_scheduled") ||
      state.desiredAction !== "upsert" ||
      state.desiredEpoch !== intent.epoch ||
      state.desiredFingerprint !== intent.fingerprint ||
      state.desiredIndexId !== intent.indexId
    ) {
      return [];
    }
    const outcome = nextBackoff({
      reason: disposition.type,
      failuresBefore: state.noProgressAttempts,
      baseMs: CORPUS_PROJECTION_HAND_BACK_BACKOFF_BASE_MS,
      capMs: CORPUS_PROJECTION_RETRY_BACKOFF_CAP_MS,
      // A pass without progress never quarantines the work: only a failure
      // of the work itself is charged (`failureAttempts`).
      backoffsBeforeQuarantine: Number.MAX_SAFE_INTEGER,
      quarantine: "untimed",
      now: transitionAt,
    });
    if (outcome.type !== "backoff") {
      return panic("A hand-back backoff never quarantines");
    }
    // A state already waiting out a failure's retry keeps that failure and
    // the later of the two retry times: the pass adds to its no-progress
    // count, and never shortens or relabels the wait.
    const waitingUntil =
      state.workStatus === "retry_scheduled" ? state.retryNotBefore : null;
    return [
      {
        entityId: intent.entityId,
        attempts: outcome.attempts,
        retryNotBefore:
          waitingUntil !== null &&
          waitingUntil.getTime() > outcome.retryNotBefore.getTime()
            ? waitingUntil
            : outcome.retryNotBefore,
        keepsFailure: waitingUntil !== null,
      },
    ];
  });
  if (backoffs.length > 0) {
    const column = (name: string) => sql`${sql.identifier(name)}`;
    const byEntity = (
      value: (backoff: (typeof backoffs)[number]) => string | number | boolean,
    ) =>
      sqlCaseFragment({
        operand: column(corpusIndexProjectionStates.entityId.name),
        branches: backoffs.map(
          (backoff) =>
            sql`WHEN ${backoff.entityId}::uuid THEN ${value(backoff)}`,
        ),
        fallback: sql`NULL`,
      });
    const keepsFailure = sql`(${byEntity((backoff) => backoff.keepsFailure)})::boolean`;
    // The states were read under their row locks above, so each is still
    // eligible or waiting a retry as read.
    await transitionScopedBatch({
      tx,
      spec: CORPUS_PROJECTION_HAND_BACK_MOVES,
      identities: backoffs.map(({ entityId }) => ({
        family,
        generation,
        entityId,
      })),
      options: {
        from: ["eligible", "retry_scheduled"],
        to: "retry_scheduled",
        set: {
          retryNotBefore: sql<Date>`(${byEntity(({ retryNotBefore }) => retryNotBefore.toISOString())})::timestamptz`,
          noProgressAttempts: sql<number>`(${byEntity(({ attempts }) => attempts)})::integer`,
          lastFailureKind: sql<CorpusIndexProjectionFailureKind>`CASE WHEN ${keepsFailure} THEN ${column(corpusIndexProjectionStates.lastFailureKind.name)} ELSE 'handed_back' END`,
          lastFailureMessage: sql<string>`CASE WHEN ${keepsFailure} THEN ${column(corpusIndexProjectionStates.lastFailureMessage.name)} ELSE ${disposition.message.slice(0, 2048)}::text END`,
          updatedAt: transitionAt,
        },
      },
      recordTransitionAuditEvent: () => undefined,
    });
  }
  return backoffs.length;
};

/**
 * Cancel many reservations of one generation, and back off each state that
 * still wants its cancelled revision. Takes the generation's mutation lock,
 * then the states, then the intents in id order, as every state writer does.
 * A reservation whose lease moved on is counted as lost, not touched. A state
 * that is blocked, scheduled for repair, or names a copy whose cleanup
 * stalled is left as it is: the stall already holds the entity's append.
 */
export const settleCorpusProjectionReservationsTx = async (
  tx: Transaction,
  { leases, disposition, testNow }: SettleCorpusProjectionReservationsOptions,
): Promise<CorpusProjectionSettledReservations> => {
  // audit: skip - reservation bookkeeping on the derived public corpus projection
  const first = leases.at(0);
  if (first === undefined) {
    return { cancelled: 0, leaseLost: 0, backedOff: 0, notSuperseded: 0 };
  }
  if (
    leases.length > CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE ||
    leases.some(
      ({ family, generation }) =>
        family !== first.family || generation !== first.generation,
    ) ||
    new Set(leases.map(({ intentId }) => intentId)).size !== leases.length
  ) {
    return panic(
      "A reservation cancel names one generation's unique leases, at most one store batch",
    );
  }
  await lockCorpusIndexProjectionMutationsTx(tx, [first]);
  const states = await lockCorpusProjectionSettlementStates(tx, {
    family: first.family,
    generation: first.generation,
    entityIds: [...new Set(leases.map(({ entityId }) => entityId))],
  });
  await lockCorpusProjectionIntentsById(
    tx,
    leases.map(({ intentId }) => intentId),
  );
  const transitionAt = testNow ?? (await readPostgresClock(tx));
  const leased = sql.join(
    leases.map(
      ({ intentId, leaseToken }) => sql`(${intentId}::uuid, ${leaseToken})`,
    ),
    sql`, `,
  );
  const cancelled = await tx
    .update(corpusIndexProjectionIntents)
    .set({
      status: "cancelled",
      leaseToken: null,
      leaseExpiresAt: null,
      cancelledAt: transitionAt,
      lastError: disposition.message.slice(0, 2048),
      updatedAt: transitionAt,
    })
    .where(
      and(
        lifecycleIs(corpusIndexProjectionIntents.status, "reserved"),
        sql`(${corpusIndexProjectionIntents.id}, ${corpusIndexProjectionIntents.leaseToken}) IN (${leased})`,
      ),
    )
    .returning({
      entityId: corpusIndexProjectionIntents.entityId,
      epoch: corpusIndexProjectionIntents.epoch,
      fingerprint: corpusIndexProjectionIntents.fingerprint,
      indexId: corpusIndexProjectionIntents.indexId,
    });
  const backedOff = await backOffUnprogressedCorpusProjectionStatesTx(tx, {
    family: first.family,
    generation: first.generation,
    states,
    cancelled,
    disposition,
    transitionAt,
  });
  return {
    cancelled: cancelled.length,
    leaseLost: leases.length - cancelled.length,
    backedOff,
    notSuperseded: disposition.type === "superseded" ? backedOff : 0,
  };
};

/**
 * A failure kind the reservation classification records. A canonically
 * invalid row is quarantined only through the one quarantine
 * (`quarantineCanonicalInvalidCorpusProjectionStatesTx`), never classified.
 */
type CorpusProjectionReservationFailureKind = Exclude<
  CorpusIndexProjectionFailureKind,
  "canonical_invalid"
>;

export type CorpusProjectionReservationFailure =
  | {
      status: "retry_scheduled";
      kind: CorpusProjectionReservationFailureKind;
      retryDelayMs: number;
      maxAttempts: number;
      message: string;
    }
  | {
      status: "blocked";
      kind: CorpusProjectionReservationFailureKind;
      message: string;
    };

/**
 * Only the lease's release, for a revision whose canonical row cannot become
 * projection input: the state is quarantined through the one quarantine
 * (`releaseCorpusProjectionReservationForQuarantineTx`).
 */
type CorpusProjectionQuarantineRelease = {
  status: "release_for_quarantine";
  message: string;
};

type ClassifyCorpusProjectionReservationFailureOptions = {
  intentId: ProjectionIntentId;
  leaseToken: string;
  failure:
    CorpusProjectionReservationFailure | CorpusProjectionQuarantineRelease;
  testNow?: Date | undefined;
};

export const CORPUS_PROJECTION_RETRY_MIN_MS = 1000;
export const CORPUS_PROJECTION_RETRY_MAX_MS = 7 * 24 * 60 * 60_000;
export const CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MIN = 1;
export const CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MAX = 100;
/**
 * The longest a doubling retry waits (`classifyCorpusProjectionReservationFailureTx`).
 * A policy delay above it is kept as it is.
 */
export const CORPUS_PROJECTION_RETRY_BACKOFF_CAP_MS = 6 * 60 * 60_000;

export type CorpusProjectionReservationFailureResult =
  "retry_scheduled" | "blocked" | "stale_cancelled" | "lease_lost";

/**
 * Cancel one leased revision whose canonical row cannot become projection
 * input. `held` means its state still desires the revision; the caller then
 * quarantines that state through the one quarantine
 * (`quarantineCanonicalInvalidCorpusProjectionStatesTx`), which needs no
 * lease: the row's invalidity, not the revision, blocks it.
 */
export const releaseCorpusProjectionReservationForQuarantineTx = async (
  tx: Transaction,
  {
    intentId,
    leaseToken,
    message,
    testNow,
  }: {
    intentId: ProjectionIntentId;
    leaseToken: string;
    message: string;
    testNow?: Date | undefined;
  },
): Promise<"held" | "stale_cancelled" | "lease_lost"> => {
  const released = await classifyCorpusProjectionReservationFailureTx(tx, {
    intentId,
    leaseToken,
    failure: { status: "release_for_quarantine", message },
    testNow,
  });
  switch (released) {
    case "held":
    case "stale_cancelled":
    case "lease_lost":
      return released;
    case "retry_scheduled":
    case "blocked":
      return panic(`A quarantine release classified its state ${released}`);
    default:
      released satisfies never;
      return panic(`Unhandled release outcome: ${String(released)}`);
  }
};

/**
 * Finish one unattempted revision and durably move its exact desired state out
 * of the eligible queue. A newer desired epoch resets this classification.
 * A release for quarantine only finishes the revision and returns `held`
 * when its state still desires it and can take a write.
 */
export const classifyCorpusProjectionReservationFailureTx = async (
  tx: Transaction,
  {
    intentId,
    leaseToken,
    failure,
    testNow,
  }: ClassifyCorpusProjectionReservationFailureOptions,
): Promise<CorpusProjectionReservationFailureResult | "held"> => {
  if (
    failure.status === "retry_scheduled" &&
    (!Number.isSafeInteger(failure.retryDelayMs) ||
      failure.retryDelayMs < CORPUS_PROJECTION_RETRY_MIN_MS ||
      failure.retryDelayMs > CORPUS_PROJECTION_RETRY_MAX_MS)
  ) {
    return panic(
      `Corpus projection retry delay must be an integer from ${CORPUS_PROJECTION_RETRY_MIN_MS} to ${CORPUS_PROJECTION_RETRY_MAX_MS} milliseconds`,
    );
  }
  if (
    failure.status === "retry_scheduled" &&
    (!Number.isSafeInteger(failure.maxAttempts) ||
      failure.maxAttempts < CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MIN ||
      failure.maxAttempts > CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MAX)
  ) {
    return panic(
      `Corpus projection retry attempt limit must be an integer from ${CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MIN} to ${CORPUS_PROJECTION_RETRY_ATTEMPT_LIMIT_MAX}`,
    );
  }
  const identities = await tx
    .select({
      family: corpusIndexProjectionIntents.family,
      generation: corpusIndexProjectionIntents.generation,
      entityId: corpusIndexProjectionIntents.entityId,
      epoch: corpusIndexProjectionIntents.epoch,
      fingerprint: corpusIndexProjectionIntents.fingerprint,
      indexId: corpusIndexProjectionIntents.indexId,
    })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.id, intentId),
        lifecycleIs(corpusIndexProjectionIntents.status, "reserved"),
        eq(corpusIndexProjectionIntents.leaseToken, leaseToken),
      ),
    )
    .limit(1);
  const identity = identities.at(0);
  if (identity === undefined) {
    return "lease_lost";
  }
  await lockCorpusIndexProjectionMutationsTx(tx, [identity]);
  const { state, intent } = await lockProjectionFailureRowsTx(tx, {
    ...identity,
    intentId,
    leaseToken,
    status: "reserved",
  });
  if (intent === undefined) {
    return "lease_lost";
  }
  const transitionAt = testNow ?? (await readPostgresClock(tx));
  await tx
    .update(corpusIndexProjectionIntents)
    .set({
      status: "cancelled",
      leaseToken: null,
      leaseExpiresAt: null,
      cancelledAt: transitionAt,
      lastError: failure.message.slice(0, 2048),
      updatedAt: transitionAt,
    })
    .where(eq(corpusIndexProjectionIntents.id, intentId));
  if (!isStillDesiredProjection(state, intent)) {
    return "stale_cancelled";
  }
  // A state whose named copy's cleanup stalled since the reservation takes
  // no write (`corpusProjectionStateNamesStalledCopy`): classifying it would
  // abort every classification this transaction holds. The revision is
  // cancelled and the state left eligible; the stall holds the entity's next
  // append until an operator requeues it.
  const held = await lockCorpusProjectionStatesNamingStalledCopies(tx, [
    intent,
  ]);
  if (held.length > 0) {
    // Loaded here: the migration runner imports this module, never the logger.
    const { logCorpusProjectionStalledCleanupHeld } =
      await import("@/api/lib/legal-search/corpus-index-projection-quarantine-log");
    for (const heldState of held) {
      logCorpusProjectionStalledCleanupHeld(heldState);
    }
    return "stale_cancelled";
  }
  if (failure.status === "release_for_quarantine") {
    return "held";
  }
  const nextFailureAttempts = sql<number>`${corpusIndexProjectionStates.failureAttempts} + 1`;
  const retryExhausted =
    failure.status === "retry_scheduled"
      ? sql<boolean>`${nextFailureAttempts} >= ${failure.maxAttempts}`
      : sql<boolean>`true`;
  const nextWorkStatus = sql<"retry_scheduled" | "blocked">`CASE
    WHEN ${retryExhausted} THEN 'blocked'
    ELSE 'retry_scheduled'
  END`;
  // The delay doubles with each failure of the same desired state, from the
  // policy's delay up to `CORPUS_PROJECTION_RETRY_BACKOFF_CAP_MS`: an entity
  // that keeps failing costs a revision per doubling, not one per pass. A
  // desired-state change resets the attempts, and with them the delay.
  const retryAt =
    failure.status === "retry_scheduled"
      ? sql<Date>`${transitionAt}::timestamptz + least(
          ${Math.max(failure.retryDelayMs, CORPUS_PROJECTION_RETRY_BACKOFF_CAP_MS)}::float8,
          ${failure.retryDelayMs}::float8 * power(
            2::float8,
            least(${corpusIndexProjectionStates.failureAttempts}, 62)
          )
        ) * INTERVAL '1 millisecond'`
      : sql<Date | null>`NULL::timestamptz`;
  const retryNotBefore = sql<Date | null>`CASE
    WHEN ${retryExhausted} THEN NULL::timestamptz
    ELSE ${retryAt}
  END`;
  const updatedStates = await tx
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: nextWorkStatus,
      retryNotBefore,
      failureAttempts: nextFailureAttempts,
      lastFailureKind: failure.kind,
      lastFailureMessage: failure.message.slice(0, 2048),
      updatedAt: transitionAt,
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.family, intent.family),
        eq(corpusIndexProjectionStates.generation, intent.generation),
        eq(corpusIndexProjectionStates.entityId, intent.entityId),
        lifecycleIs(corpusIndexProjectionStates.desiredAction, "upsert"),
        eq(corpusIndexProjectionStates.desiredEpoch, intent.epoch),
        eq(corpusIndexProjectionStates.desiredFingerprint, intent.fingerprint),
        eq(corpusIndexProjectionStates.desiredIndexId, intent.indexId),
      ),
    )
    .returning({ workStatus: corpusIndexProjectionStates.workStatus });
  const workStatus = updatedStates.at(0)?.workStatus;
  switch (workStatus) {
    case "retry_scheduled":
    case "blocked":
      return workStatus;
    case undefined:
      return "stale_cancelled";
    case "eligible":
    case "repair_scheduled":
      return panic(
        `Projection failure classification returned ${workStatus} work`,
      );
    default:
      workStatus satisfies never;
      return panic(`Unhandled work status: ${String(workStatus)}`);
  }
};
