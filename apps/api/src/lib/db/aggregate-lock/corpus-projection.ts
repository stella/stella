import { panic } from "better-result";
import {
  and,
  asc,
  eq,
  getColumns,
  inArray,
  isNull,
  lte,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";

import { lifecycleIn, lifecycleIs } from "@/api/db/literal-comparison";
import { anyOf } from "@/api/db/predicates";
import {
  corpusIndexGenerations,
  corpusIndexGenerationSeedingPasses,
  corpusIndexProjectionDeleteTasks,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  corpusIndexRouteDateWalks,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import type { CorpusRevisionRetrieval } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusIndexProjectionAppendGateIsClear,
  corpusIndexProjectionAppendHold,
  corpusIndexProjectionAppendIsReachableBesideNamedCopy,
  corpusIndexProjectionAppendIsUnblocked,
  corpusIndexProjectionAppendRequestCap,
  corpusIndexProjectionAppendRequestIsFull,
  corpusIndexProjectionCleanupIsDue,
  corpusIndexProjectionIsBlocked,
  corpusIndexProjectionNeedsWork,
  type CorpusProjectionAppendGateOptions,
} from "@/api/lib/legal-search/corpus-index-projection-sql";

import { type ExecuteTransaction, withAggregateLock } from "../aggregate-lock";
import type { AggregateIdentities } from "../aggregate-lock-entries/identities.gen";

type CorpusProjectionRepairStatesOptions = {
  family: CorpusFamily;
  /** Canonical ids of the family, their rows already locked. */
  entityIds: readonly string[];
  generations: readonly string[];
};

const pendingDesiredState = corpusIndexProjectionNeedsWork(
  corpusIndexProjectionStates,
);

const appendIsUnblocked = corpusIndexProjectionAppendIsUnblocked(
  corpusIndexProjectionStates,
);

const appendIsReachableBesideNamedCopy =
  corpusIndexProjectionAppendIsReachableBesideNamedCopy(
    corpusIndexProjectionStates,
  );

/** The gate's view of the state's entity, correlated to `corpus_index_projection_states`. */
const stateAppendGate = (
  retrieval: CorpusRevisionRetrieval,
): CorpusProjectionAppendGateOptions => ({
  retrieval,
  namedRevision: corpusIndexProjectionStates.appliedRevision,
  others: (condition) => sql`
      SELECT 1
      FROM ${corpusIndexProjectionIntents} outstanding
      WHERE outstanding.family = ${corpusIndexProjectionStates.family}
        AND outstanding.generation = ${corpusIndexProjectionStates.generation}
        AND outstanding.entity_id = ${corpusIndexProjectionStates.entityId}
        AND ${condition({ status: sql`outstanding.status`, id: sql`outstanding.id` })}`,
});

/**
 * No other revision of the state's entity holds its append back
 * (`corpusIndexProjectionAppendGateIsClear`), correlated to
 * `corpus_index_projection_states`.
 */
export const corpusProjectionAppendGateIsClear = (
  retrieval: CorpusRevisionRetrieval,
): SQL => corpusIndexProjectionAppendGateIsClear(stateAppendGate(retrieval));

/**
 * Which hold the same gate puts on the state's entity
 * (`corpusIndexProjectionAppendHold`), for the surfaces that name it.
 */
export const corpusProjectionAppendHold = (
  retrieval: CorpusRevisionRetrieval,
) => corpusIndexProjectionAppendHold(stateAppendGate(retrieval));

/**
 * Which states the walk may reach at all. A `query_only` generation leaves
 * out a replacement of a named copy until that copy settles
 * (`corpusIndexProjectionAppendIsUnblocked`, the partial index the walk then
 * reads). A generation whose hits carry their revision appends a replacement
 * at a newer epoch beside the named copy, so it reaches those as well, and
 * the gate decides (`corpusIndexProjectionAppendIsReachableBesideNamedCopy`).
 */
const appendWalkReaches = (retrieval: CorpusRevisionRetrieval): SQL => {
  switch (retrieval.type) {
    case "query_only":
      return appendIsUnblocked;
    case "stored":
      return appendIsReachableBesideNamedCopy;
    default:
      retrieval satisfies never;
      return panic(`Unhandled revision retrieval: ${String(retrieval)}`);
  }
};

/**
 * A state the append walk takes once its queue instant comes: an upsert that
 * needs work, that the walk reaches (`appendWalkReaches`), and that has
 * nothing holding its append back. The walk's own predicate; the
 * deferred-state wake reads the same one.
 */
const appendWalkTakes = (retrieval: CorpusRevisionRetrieval) =>
  and(
    lifecycleIs(corpusIndexProjectionStates.desiredAction, "upsert"),
    lifecycleIn(corpusIndexProjectionStates.workStatus, [
      "eligible",
      "retry_scheduled",
      "repair_scheduled",
    ]),
    pendingDesiredState,
    appendWalkReaches(retrieval),
    corpusProjectionAppendGateIsClear(retrieval),
  );

/**
 * States of an active generation (building or serving, as the walk reads)
 * that the walk would take but that a settlement bound queued for later:
 * no failure backoff, `updated_at` after the transaction's `now()`. Only a
 * caller that knows the generation stores its revision may wake them.
 */
export const corpusProjectionDeferredAppendStates = ({
  family,
  generation,
  retrieval,
}: {
  family: CorpusFamily;
  generation: string;
  retrieval: CorpusRevisionRetrieval;
}): SQL =>
  and(
    eq(corpusIndexProjectionStates.family, family),
    eq(corpusIndexProjectionStates.generation, generation),
    sql`EXISTS (
      SELECT 1
      FROM ${corpusIndexGenerations} registered
      WHERE registered.family = ${corpusIndexProjectionStates.family}
        AND registered.generation = ${corpusIndexProjectionStates.generation}
        AND registered.status IN ('building', 'serving')
    )`,
    isNull(corpusIndexProjectionStates.retryNotBefore),
    sql`${corpusIndexProjectionStates.updatedAt} > now()`,
    appendWalkTakes(retrieval),
  ) ?? panic("The deferred-state predicate is empty");

type CorpusProjectionReservationQueueOptions = {
  family: CorpusFamily;
  generation: string;
  /** The generation's `corpusIndexRevisionRetrieval`, from its manifest. */
  revisionRetrieval: CorpusRevisionRetrieval;
  limit: number;
  eligibilityAt: Date;
  scopedEntityIds: readonly string[] | null;
  scopedIndexId: string | null;
  /** Physical indexes no append may reach yet (`unattestedCorpusIndexIdsTx`). */
  excludedIndexIds: readonly string[];
  /**
   * Start the walk after this queue key, exclusively. The key is the queue's
   * own order, `coalesce(retry_not_before, updated_at)` as PostgreSQL text
   * (exact to the microsecond) and the entity id, so a walker resumes where
   * it stopped instead of reading its own unproven backlog again.
   */
  after?: CorpusProjectionReservationQueueKey | null;
  /**
   * Only entities at the full request cap. One a failed shared append capped
   * is sent by the per-row path, which groups it by its cap.
   */
  fullRequestsOnly?: boolean;
  /** Entities the caller will not take this time; they keep their place. */
  skipEntityIds?: readonly string[];
  /**
   * `claim` (a reservation) locks what it reads and skips rows another
   * reservation holds; `peek` (a read of how far behind a route is) locks
   * nothing, so it never makes a reservation skip a row.
   */
  lock?: "claim" | "peek";
};

/** One position in the reservation queue's order. */
export type CorpusProjectionReservationQueueKey = {
  runnableAt: string;
  entityId: string;
};

/**
 * The reservation queue read. Exported so the plan guard explains the exact
 * statement the append cycle issues rather than a copy of it.
 */
export const corpusProjectionReservationQueue = (
  tx: Transaction,
  {
    family,
    generation,
    revisionRetrieval,
    limit,
    eligibilityAt,
    scopedEntityIds,
    scopedIndexId,
    excludedIndexIds,
    after = null,
    fullRequestsOnly = false,
    skipEntityIds = [],
    lock = "claim",
  }: CorpusProjectionReservationQueueOptions,
) => {
  const runnableAt = sql<Date>`coalesce(
    ${corpusIndexProjectionStates.retryNotBefore},
    ${corpusIndexProjectionStates.updatedAt}
  )`;
  const queue = tx
    .select({
      runnableAt: sql<string>`(${runnableAt})::text`,
      runnableAtMs: sql<number>`(extract(epoch FROM ${runnableAt}) * 1000)::float8`,
      entityId: corpusIndexProjectionStates.entityId,
      epoch: corpusIndexProjectionStates.desiredEpoch,
      fingerprint: corpusIndexProjectionStates.desiredFingerprint,
      indexId: corpusIndexProjectionStates.desiredIndexId,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
      appendRequestCap: corpusIndexProjectionAppendRequestCap(
        corpusIndexProjectionStates,
      ),
    })
    .from(corpusIndexProjectionStates)
    .innerJoin(
      corpusIndexGenerations,
      and(
        eq(corpusIndexGenerations.family, corpusIndexProjectionStates.family),
        eq(
          corpusIndexGenerations.generation,
          corpusIndexProjectionStates.generation,
        ),
      ),
    )
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        scopedEntityIds === null
          ? undefined
          : inArray(corpusIndexProjectionStates.entityId, scopedEntityIds),
        scopedIndexId === null
          ? undefined
          : eq(corpusIndexProjectionStates.desiredIndexId, scopedIndexId),
        // An unattested group's desired state stays eligible and waits here:
        // it is appended once the group is attested, never before.
        excludedIndexIds.length === 0
          ? undefined
          : notInArray(corpusIndexProjectionStates.desiredIndexId, [
              ...excludedIndexIds,
            ]),
        skipEntityIds.length === 0
          ? undefined
          : notInArray(corpusIndexProjectionStates.entityId, [
              ...skipEntityIds,
            ]),
        fullRequestsOnly
          ? corpusIndexProjectionAppendRequestIsFull(
              corpusIndexProjectionStates,
            )
          : undefined,
        after === null
          ? undefined
          : sql`(${runnableAt}, ${corpusIndexProjectionStates.entityId}) > (${after.runnableAt}::timestamptz, ${after.entityId})`,
        lte(runnableAt, eligibilityAt),
        inArray(corpusIndexGenerations.status, ["building", "serving"]),
        appendWalkTakes(revisionRetrieval),
      ),
    )
    .orderBy(asc(runnableAt), asc(corpusIndexProjectionStates.entityId))
    .limit(limit);
  switch (lock) {
    case "claim":
      return queue.for("update", {
        of: corpusIndexProjectionStates,
        skipLocked: true,
      });
    case "peek":
      return queue;
    default:
      lock satisfies never;
      return panic(`Unhandled reservation queue lock: ${String(lock)}`);
  }
};

/**
 * Requeue at the present the next `limit` projection states `where` selects:
 * rows taken in key order, a row another transaction holds left for a later
 * batch, so the statement never waits on a writer. Only `updated_at` is
 * written. Returns one row per state woken.
 */
export const wakeCorpusProjectionStatesQuery = ({
  where,
  limit,
}: {
  where: SQL;
  limit: number;
}): SQL => sql`
  WITH due AS (
    SELECT ${corpusIndexProjectionStates.family} AS family,
      ${corpusIndexProjectionStates.generation} AS generation,
      ${corpusIndexProjectionStates.entityId} AS entity_id
    FROM ${corpusIndexProjectionStates}
    WHERE ${where}
    ORDER BY ${corpusIndexProjectionStates.family},
      ${corpusIndexProjectionStates.generation},
      ${corpusIndexProjectionStates.entityId}
    LIMIT ${limit}
    FOR UPDATE OF ${corpusIndexProjectionStates} SKIP LOCKED
  )
  UPDATE ${corpusIndexProjectionStates}
  SET updated_at = now()
  FROM due
  WHERE ${corpusIndexProjectionStates.family} = due.family
    AND ${corpusIndexProjectionStates.generation} = due.generation
    AND ${corpusIndexProjectionStates.entityId} = due.entity_id
  RETURNING ${corpusIndexProjectionStates.entityId}`;

type CorpusIndexGenerationKey = { family: CorpusFamily; generation: string };

/**
 * One generation's registry row, share-locked. Every lifecycle transition
 * locks the row for update before it changes the status, so the generation
 * stays in its status until this transaction ends. The seeding walk takes it
 * first, then its pass (`lockCorpusIndexGenerationSeedingPass`).
 */
export const lockCorpusIndexGenerationShared = async (
  tx: Transaction,
  { family, generation }: CorpusIndexGenerationKey,
) =>
  (
    await tx
      .select()
      .from(corpusIndexGenerations)
      .where(
        and(
          eq(corpusIndexGenerations.family, family),
          eq(corpusIndexGenerations.generation, generation),
        ),
      )
      .limit(1)
      .for("share")
  ).at(0);

/**
 * One generation's seeding pass, locked for update after the registry row,
 * so two walkers of one generation never advance the same pass.
 */
export const lockCorpusIndexGenerationSeedingPass = async (
  tx: Transaction,
  { family, generation }: CorpusIndexGenerationKey,
) =>
  (
    await tx
      .select()
      .from(corpusIndexGenerationSeedingPasses)
      .where(
        and(
          eq(corpusIndexGenerationSeedingPasses.family, family),
          eq(corpusIndexGenerationSeedingPasses.generation, generation),
        ),
      )
      .limit(1)
      .for("update")
  ).at(0);

/**
 * One route's decision-date walk, locked for update after the registry row,
 * so two walkers of one route never advance the same walk.
 */
export const lockCorpusIndexRouteDateWalk = async (
  tx: Transaction,
  {
    family,
    generation,
    indexId,
  }: CorpusIndexGenerationKey & { indexId: string },
) =>
  (
    await tx
      .select({
        startedAt: corpusIndexRouteDateWalks.startedAt,
        // As text: `-infinity` has no JavaScript date.
        afterDate: sql<
          string | null
        >`${corpusIndexRouteDateWalks.afterDate}::text`,
        afterEntityId: corpusIndexRouteDateWalks.afterEntityId,
        walkedCount: corpusIndexRouteDateWalks.walkedCount,
        seededCount: corpusIndexRouteDateWalks.seededCount,
        deferredCount: corpusIndexRouteDateWalks.deferredCount,
        firstSeq: corpusIndexRouteDateWalks.firstSeq,
        lastSeq: corpusIndexRouteDateWalks.lastSeq,
        completedAt: corpusIndexRouteDateWalks.completedAt,
      })
      .from(corpusIndexRouteDateWalks)
      .where(
        and(
          eq(corpusIndexRouteDateWalks.family, family),
          eq(corpusIndexRouteDateWalks.generation, generation),
          eq(corpusIndexRouteDateWalks.indexId, indexId),
        ),
      )
      .limit(1)
      .for("update")
  ).at(0);

/**
 * State rows precede their revisions in the projection lock order. Settling a
 * revision writes its entity's state row: through a trigger when the state
 * still names it, and to wake a state that stopped naming it and waits for it
 * to settle. Settlement takes these first, so it never waits on a writer that
 * holds a state and then its revision.
 */
export const lockCorpusProjectionStatesOfRevisions = async (
  tx: Transaction,
  revisionIds: readonly SafeId<"corpusIndexProjectionIntent">[],
) =>
  await tx
    .select({ entityId: corpusIndexProjectionStates.entityId })
    .from(corpusIndexProjectionStates)
    .where(
      sql`(${corpusIndexProjectionStates.family}, ${corpusIndexProjectionStates.generation}, ${corpusIndexProjectionStates.entityId})
        IN (${tx
          .select({
            family: corpusIndexProjectionIntents.family,
            generation: corpusIndexProjectionIntents.generation,
            entityId: corpusIndexProjectionIntents.entityId,
          })
          .from(corpusIndexProjectionIntents)
          .where(inArray(corpusIndexProjectionIntents.id, [...revisionIds]))})`,
    )
    .orderBy(
      asc(corpusIndexProjectionStates.family),
      asc(corpusIndexProjectionStates.generation),
      asc(corpusIndexProjectionStates.entityId),
    )
    .limit(revisionIds.length)
    .for("update");

type CorpusProjectionServingStatesOptions = {
  family: CorpusFamily;
  generation: string;
  entityIds: readonly string[];
};

/**
 * The states serving a cleanup page, in entity order, skipping any another
 * transaction holds: the claim decides whether a revision is served only
 * under its state's lock, and never waits for one.
 */
export const lockCorpusProjectionServingStatesForCleanup = async (
  tx: Transaction,
  { family, generation, entityIds }: CorpusProjectionServingStatesOptions,
) =>
  await tx
    .select({ entityId: corpusIndexProjectionStates.entityId })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
      ),
    )
    .orderBy(asc(corpusIndexProjectionStates.entityId))
    .limit(entityIds.length)
    .for("update", { skipLocked: true });

/**
 * `corpus_index_projection_states_replacement_route_idx`'s predicate, word
 * for word and with literals rather than bound values, so even a generic
 * plan can prove the index covers a query and never walks the generation.
 * Its entries are exactly the states whose named copy a replacement waits
 * behind, blocked ones among them.
 */
const queryOnlyReplacementBacklog = sql`${corpusIndexProjectionStates.desiredAction} = 'upsert'
  AND ${corpusIndexProjectionStates.appliedAction} = 'upsert'
  AND ${corpusIndexProjectionStates.appliedRevision} IS NOT NULL
  AND ${corpusIndexProjectionStates.appliedIndexId} IS NOT NULL
  AND ${corpusIndexProjectionStates.desiredEpoch} > ${corpusIndexProjectionStates.appliedEpoch}`;

/**
 * The desired indexes of one generation's replacement backlog, in id order:
 * a loose scan of `corpus_index_projection_states_replacement_route_idx`,
 * which reads one entry per distinct index id, never the backlog
 * (`corpus-index.projection-query-only-replacement-index-ids` in the
 * query-plan contracts). The claim then walks each index's queue in order.
 */
export const corpusProjectionQueryOnlyReplacementIndexIdsQuery = ({
  family,
  generation,
}: {
  family: CorpusFamily;
  generation: string;
}) => {
  const states = corpusIndexProjectionStates;
  const scope = sql`${states.family} = ${family}
    AND ${states.generation} = ${generation}
    AND ${queryOnlyReplacementBacklog}`;
  return sql<{ index_id: string }>`
    WITH RECURSIVE backlog_index(index_id) AS (
      (
        SELECT ${states.desiredIndexId} FROM ${states}
        WHERE ${scope}
        ORDER BY ${states.desiredIndexId}
        LIMIT 1
      )
      UNION ALL
      SELECT (
        SELECT ${states.desiredIndexId} FROM ${states}
        WHERE ${scope}
          AND ${states.desiredIndexId} > backlog_index.index_id
        ORDER BY ${states.desiredIndexId}
        LIMIT 1
      )
      FROM backlog_index
      WHERE backlog_index.index_id IS NOT NULL
    )
    SELECT index_id FROM backlog_index WHERE index_id IS NOT NULL`;
};

type CorpusProjectionQueryOnlyReplacementOptions = {
  family: CorpusFamily;
  generation: string;
  /** The backlog's desired indexes (`corpusProjectionQueryOnlyReplacementIndexIdsQuery`). */
  desiredIndexIds: readonly string[];
  limit: number;
  scopedEntityIds: readonly string[] | null;
};

/**
 * The states whose `applied` named copy a replacement waits behind, skipping
 * any another transaction holds: each desires an upsert at a newer epoch
 * than the copy it names, and its work is not blocked.
 *
 * `limit` is split exactly across the desired indexes with a claimable
 * state. Each takes `floor(limit / n)`; the `limit % n` whose oldest
 * claimable state waited longest take one more. When `limit` is below `n`,
 * those are the only indexes served that turn. A served index's head leaves
 * the backlog, and states that join later queue behind every waiting head,
 * so each index's turn comes: no index waits behind another's backlog.
 *
 * With the index id fixed, each walk reads
 * `corpus_index_projection_states_replacement_route_idx` in its own order
 * and stops at its share. The only sort is of one head per index, never the
 * backlog (`corpus-index.projection-query-only-replacement-claim` in the
 * query-plan contracts). A blocked state stays in that index and is read and
 * passed over while it sits ahead of the states taken. For the erasure turn's
 * retirement of such copies (`retireReplacedQueryOnlyCopiesTx`), which locks
 * the copies after these. Rows: `family`, `generation`, `entityId`.
 */
export const corpusProjectionQueryOnlyReplacementClaimQuery = (
  tx: Transaction,
  {
    family,
    generation,
    desiredIndexIds,
    limit,
    scopedEntityIds,
  }: CorpusProjectionQueryOnlyReplacementOptions,
): SQL => {
  const walk = (bound: SQL, lock: SQL) =>
    queryOnlyReplacementIndexWalk(tx, {
      family,
      generation,
      desiredIndexId: sql`backlog_index.index_id`,
      scopedEntityIds,
      limit: bound,
      lock,
    });
  const batch = sql`${limit}::integer`;
  // The head is read without a lock, only to rank the index; the claim's own
  // walk locks what it takes and skips what another transaction holds.
  return sql`
    WITH backlog_head AS (
      SELECT
        backlog_index.index_id,
        row_number() OVER (
          ORDER BY head.updated_at, head.entity_id, backlog_index.index_id
        ) AS ord,
        count(*) OVER () AS indexes
      FROM unnest(ARRAY[${sql.join(
        desiredIndexIds.map((indexId) => sql`${indexId}`),
        sql`, `,
      )}]::text[]) AS backlog_index(index_id)
      CROSS JOIN LATERAL (${walk(sql`1`, sql.empty())}) AS head
    )
    SELECT claimed.family, claimed.generation, claimed.entity_id AS "entityId"
    FROM backlog_head AS backlog_index
    CROSS JOIN LATERAL (${walk(
      sql`${batch} / backlog_index.indexes
        + CASE WHEN backlog_index.ord <= ${batch} % backlog_index.indexes
            THEN 1 ELSE 0 END`,
      sql`FOR UPDATE OF ${corpusIndexProjectionStates} SKIP LOCKED`,
    )}) AS claimed
    LIMIT ${batch}`;
};

/**
 * One desired index's walk of the replacement backlog, oldest queue position
 * first, up to `limit` (an expression that may read the lateral
 * `backlog_index` row), then `lock`.
 */
const queryOnlyReplacementIndexWalk = (
  tx: Transaction,
  {
    family,
    generation,
    desiredIndexId,
    scopedEntityIds,
    limit,
    lock,
  }: {
    family: CorpusFamily;
    generation: string;
    desiredIndexId: SQL;
    scopedEntityIds: readonly string[] | null;
    limit: SQL;
    lock: SQL;
  },
): SQL => sql`${queryOnlyReplacementIndexRows(tx, {
  family,
  generation,
  desiredIndexId,
  scopedEntityIds,
}).getSQL()}
    ORDER BY ${corpusIndexProjectionStates.updatedAt},
      ${corpusIndexProjectionStates.entityId}
    LIMIT ${limit}
    ${lock}`;

/** The states of one desired index's replacement backlog, in no order. */
const queryOnlyReplacementIndexRows = (
  tx: Transaction,
  {
    family,
    generation,
    desiredIndexId,
    scopedEntityIds,
  }: {
    family: CorpusFamily;
    generation: string;
    desiredIndexId: SQL;
    scopedEntityIds: readonly string[] | null;
  },
) =>
  tx
    .select({
      family: corpusIndexProjectionStates.family,
      generation: corpusIndexProjectionStates.generation,
      entityId: corpusIndexProjectionStates.entityId,
      updatedAt: corpusIndexProjectionStates.updatedAt,
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        eq(corpusIndexProjectionStates.desiredIndexId, desiredIndexId),
        scopedEntityIds === null
          ? undefined
          : inArray(corpusIndexProjectionStates.entityId, [...scopedEntityIds]),
        queryOnlyReplacementBacklog,
        sql`NOT ${corpusIndexProjectionIsBlocked(corpusIndexProjectionStates.workStatus)}`,
        // One probe per state the walk reaches, keyed by the entity as well as
        // the id. `OFFSET 0` keeps it a per-row probe: as a semi-join the
        // planner may hash every applied revision of the generation and sort
        // the backlog, where the walk should stop at the limit.
        sql`EXISTS (
          SELECT 1
          FROM ${corpusIndexProjectionIntents} named
          WHERE named.family = ${corpusIndexProjectionStates.family}
            AND named.generation = ${corpusIndexProjectionStates.generation}
            AND named.entity_id = ${corpusIndexProjectionStates.entityId}
            AND named.id = ${corpusIndexProjectionStates.appliedRevision}
            AND named.status = 'applied'
          OFFSET 0
        )`,
      ),
    );

/**
 * One generation's states by entity, in entity order, waiting for any another
 * transaction holds. For an operator pass that reads its page unlocked and
 * decides under these locks.
 */
export const lockCorpusProjectionStatesByEntity = async (
  tx: Transaction,
  { family, generation, entityIds }: CorpusProjectionServingStatesOptions,
) =>
  await tx
    .select({ entityId: corpusIndexProjectionStates.entityId })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
      ),
    )
    .orderBy(asc(corpusIndexProjectionStates.entityId))
    .limit(entityIds.length)
    .for("update");

type CorpusProjectionDeleteTaskRoute = {
  family: CorpusFamily;
  generation: string;
  indexId: string;
};

const corpusProjectionDeleteTaskRoute = ({
  family,
  generation,
  indexId,
}: CorpusProjectionDeleteTaskRoute) =>
  and(
    eq(corpusIndexProjectionDeleteTasks.family, family),
    eq(corpusIndexProjectionDeleteTasks.generation, generation),
    eq(corpusIndexProjectionDeleteTasks.indexId, indexId),
  );

/**
 * Planned settlement tasks of one index whose lease is still free, in queue
 * order, at most `limit`, skipping any another transaction holds: the
 * settlement claim read its plan without locks, and never waits for a task.
 */
export const lockFreeCorpusProjectionDeleteTasks = async (
  tx: Transaction,
  {
    deleteOpstamps,
    limit,
    ...route
  }: CorpusProjectionDeleteTaskRoute & {
    deleteOpstamps: readonly bigint[];
    limit: number;
  },
) =>
  await tx
    .select({
      deleteOpstamp: corpusIndexProjectionDeleteTasks.deleteOpstamp,
      taskCreatedAt: corpusIndexProjectionDeleteTasks.taskCreatedAt,
    })
    .from(corpusIndexProjectionDeleteTasks)
    .where(
      and(
        corpusProjectionDeleteTaskRoute(route),
        inArray(corpusIndexProjectionDeleteTasks.deleteOpstamp, [
          ...deleteOpstamps,
        ]),
        or(
          isNull(corpusIndexProjectionDeleteTasks.leaseExpiresAt),
          sql`${corpusIndexProjectionDeleteTasks.leaseExpiresAt} <= clock_timestamp()`,
        ),
      ),
    )
    .orderBy(
      asc(corpusIndexProjectionDeleteTasks.cleanupStartedAt),
      asc(corpusIndexProjectionDeleteTasks.deleteOpstamp),
    )
    .limit(limit)
    .for("update", { skipLocked: true });

/**
 * One settlement task, waiting for a transaction that holds it: a turn that
 * settled or reissued its revisions decides under this lock whether the task
 * is drained, so a receipt committing meanwhile is seen.
 */
export const lockCorpusProjectionDeleteTask = async (
  tx: Transaction,
  {
    deleteOpstamp,
    ...route
  }: CorpusProjectionDeleteTaskRoute & { deleteOpstamp: bigint },
) =>
  await tx
    .select({ deleteOpstamp: corpusIndexProjectionDeleteTasks.deleteOpstamp })
    .from(corpusIndexProjectionDeleteTasks)
    .where(
      and(
        corpusProjectionDeleteTaskRoute(route),
        eq(corpusIndexProjectionDeleteTasks.deleteOpstamp, deleteOpstamp),
      ),
    )
    .for("update");

/**
 * Cleanup candidates still pending and still due, after their states,
 * skipping held rows. The page that found them was read without locks, so a
 * row may have been claimed and requeued with a later fence since; such a row
 * stays queued for a later claim.
 */
export const lockPendingCorpusProjectionCleanups = async (
  tx: Transaction,
  intentIds: readonly SafeId<"corpusIndexProjectionIntent">[],
) =>
  await tx
    .select({ id: corpusIndexProjectionIntents.id })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        inArray(corpusIndexProjectionIntents.id, [...intentIds]),
        lifecycleIs(corpusIndexProjectionIntents.status, "cleanup_pending"),
        corpusIndexProjectionCleanupIsDue({
          cleanupNotBefore: corpusIndexProjectionIntents.cleanupNotBefore,
          leaseExpiresAt: corpusIndexProjectionIntents.leaseExpiresAt,
        }),
      ),
    )
    .orderBy(asc(corpusIndexProjectionIntents.id))
    .limit(intentIds.length)
    .for("update", { skipLocked: true });

/**
 * One offline projection request, before anything else its start transaction
 * reads or locks: its transactions run one at a time, so each counts what the
 * earlier ones committed and the request never starts past its plan.
 */
export const lockCorpusProjectionOfflineRequest = async (
  tx: ExecuteTransaction,
  requestId: AggregateIdentities["corpusProjectionOfflineRequest"],
): Promise<void> => {
  await withAggregateLock({
    aggregate: "corpusProjectionOfflineRequest",
    id: requestId,
    tx,
  });
};

/** Revisions a desired-state writer retires, after the states it holds. */
export const lockCorpusProjectionRevisionsAfterStates = async (
  tx: Transaction,
  intentIds: readonly SafeId<"corpusIndexProjectionIntent">[],
) =>
  await tx
    .select({ id: corpusIndexProjectionIntents.id })
    .from(corpusIndexProjectionIntents)
    .where(inArray(corpusIndexProjectionIntents.id, [...intentIds]))
    .orderBy(asc(corpusIndexProjectionIntents.id))
    .limit(intentIds.length)
    .for("update");

type CorpusProjectionAcceptedRowsOptions = {
  family: CorpusFamily;
  generation: string;
  entityIds: readonly string[];
  intentIds: readonly SafeId<"corpusIndexProjectionIntent">[];
  /**
   * Also lock the revisions the states name as applied, which a proof
   * retires when it names a replacement (`namedRevisions`).
   */
  lockNamedRevisions: boolean;
};

/**
 * The rows that recording or proving an accepted append decides on, state
 * rows before their revisions as every projection writer takes them. The
 * revisions the states name, when asked for, are locked with the accepted
 * ones, in one id-ordered pass after the states.
 */
export const lockCorpusProjectionAcceptedRows = async (
  tx: Transaction,
  {
    family,
    generation,
    entityIds,
    intentIds,
    lockNamedRevisions,
  }: CorpusProjectionAcceptedRowsOptions,
) => {
  const states = await tx
    .select()
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
      ),
    )
    .orderBy(asc(corpusIndexProjectionStates.entityId))
    .limit(entityIds.length)
    .for("update");
  const accepted = new Set<string>(intentIds);
  const named = lockNamedRevisions
    ? states.flatMap(({ appliedRevision }) =>
        appliedRevision === null || accepted.has(appliedRevision)
          ? []
          : [appliedRevision],
      )
    : [];
  const ids = [...new Set([...intentIds, ...named])];
  const locked = await tx
    .select()
    .from(corpusIndexProjectionIntents)
    .where(inArray(corpusIndexProjectionIntents.id, ids))
    .orderBy(asc(corpusIndexProjectionIntents.id))
    .limit(ids.length)
    .for("update");
  return {
    states,
    intents: locked.filter(({ id }) => accepted.has(id)),
    namedRevisions: locked.filter(({ id }) => !accepted.has(id)),
  };
};

/**
 * Lock projection intents a reservation cancel will move, in id order, after
 * the generation's mutation lock: the order every intent writer takes.
 */
export const lockCorpusProjectionIntentsById = async (
  tx: Transaction,
  intentIds: readonly SafeId<"corpusIndexProjectionIntent">[],
) =>
  await tx
    .select({ id: corpusIndexProjectionIntents.id })
    .from(corpusIndexProjectionIntents)
    .where(inArray(corpusIndexProjectionIntents.id, [...intentIds]))
    .orderBy(asc(corpusIndexProjectionIntents.id))
    .limit(intentIds.length)
    .for("update");

/**
 * The state, correlated to `corpus_index_projection_states`, names a copy
 * whose cleanup stalled. The database guard refuses every write of such a
 * state until an operator requeues the cleanup (`stalled_cleanup`), so a
 * writer that must not fail its other rows over this one passes it by.
 */
export const corpusProjectionStateNamesStalledCopy = sql`EXISTS (
      SELECT 1
      FROM ${corpusIndexProjectionIntents} stalled_copy
      WHERE stalled_copy.id = ${corpusIndexProjectionStates.appliedRevision}
        AND stalled_copy.status = 'cleanup_stalled'
    )`;

/**
 * Lock one generation's states of `entityIds`, in entity order, before the
 * intents a reservation settlement cancels: what each state still wants, its
 * wait, and whether it names a copy whose cleanup stalled
 * (`settleCorpusProjectionReservationsTx`).
 */
export const lockCorpusProjectionSettlementStates = async (
  tx: Transaction,
  {
    family,
    generation,
    entityIds,
  }: {
    family: CorpusFamily;
    generation: string;
    entityIds: readonly string[];
  },
) =>
  await tx
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      desiredAction: corpusIndexProjectionStates.desiredAction,
      desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
      desiredFingerprint: corpusIndexProjectionStates.desiredFingerprint,
      desiredIndexId: corpusIndexProjectionStates.desiredIndexId,
      workStatus: corpusIndexProjectionStates.workStatus,
      retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
      noProgressAttempts: corpusIndexProjectionStates.noProgressAttempts,
      namesStalledCopy: sql<boolean>`${corpusProjectionStateNamesStalledCopy}`,
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
      ),
    )
    .orderBy(asc(corpusIndexProjectionStates.entityId))
    .limit(entityIds.length)
    .for("update");

/**
 * Lock, in the repair batches' entity-then-generation order, the states
 * among `keys` that name a copy whose cleanup stalled: those a canonical
 * write must pass by (`corpusProjectionStateNamesStalledCopy`).
 */
export const lockCorpusProjectionStatesNamingStalledCopies = async (
  tx: Transaction,
  keys: readonly {
    family: CorpusFamily;
    generation: string;
    entityId: string;
  }[],
) => {
  const named = anyOf(
    keys.map(({ family, generation, entityId }) =>
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        eq(corpusIndexProjectionStates.entityId, entityId),
      ),
    ),
  );
  if (named === undefined) {
    return [];
  }
  return await tx
    .select({
      family: corpusIndexProjectionStates.family,
      generation: corpusIndexProjectionStates.generation,
      entityId: corpusIndexProjectionStates.entityId,
    })
    .from(corpusIndexProjectionStates)
    .where(and(named, corpusProjectionStateNamesStalledCopy))
    .orderBy(
      asc(corpusIndexProjectionStates.entityId),
      asc(corpusIndexProjectionStates.generation),
    )
    .limit(keys.length)
    .for("update");
};

/**
 * Share-lock the copies the given states name, by id, after the caller has
 * locked the states themselves: the projection lock order puts states before
 * their revisions. A cleanup reissue then cannot stall a named copy while
 * the caller decides which states to pass by
 * (`corpusProjectionStateNamesStalledCopy`), and the guard on a stalled
 * copy's state refuses none of the caller's writes.
 */
export const lockCorpusProjectionNamedCopiesForShare = async (
  tx: Transaction,
  {
    family,
    generations,
    entityIds,
  }: {
    family: CorpusFamily;
    generations: readonly string[];
    entityIds: readonly string[];
  },
) => {
  if (generations.length === 0 || entityIds.length === 0) {
    return [];
  }
  return await tx
    .select({ id: corpusIndexProjectionIntents.id })
    .from(corpusIndexProjectionIntents)
    .where(
      inArray(
        corpusIndexProjectionIntents.id,
        tx
          .select({ id: corpusIndexProjectionStates.appliedRevision })
          .from(corpusIndexProjectionStates)
          .where(
            and(
              eq(corpusIndexProjectionStates.family, family),
              inArray(corpusIndexProjectionStates.generation, [...generations]),
              inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
            ),
          ),
      ),
    )
    .orderBy(asc(corpusIndexProjectionIntents.id))
    // At most one named copy per state.
    .limit(generations.length * entityIds.length)
    .for("share");
};

/**
 * Lock the quarantined states a requeue may return: blocked as
 * `canonical_invalid` under a failure message that starts with none of
 * `currentStarts` (the current derivation's records,
 * `corpusProjectionCurrentQuarantineStarts`), a missing message included, in
 * entity order after the generation's mutation fence, passing over a row
 * another transaction holds. Spelled so the blocked states' partial index
 * answers the walk. A state that names a copy whose cleanup stalled is not
 * returned: no write can move it (`corpusProjectionStateNamesStalledCopy`),
 * and it would hold a place in every walk until the stall is requeued.
 */
export const lockRequeueableQuarantinedCorpusProjectionStates = async (
  tx: Transaction,
  {
    family,
    generation,
    currentStarts,
    entityIds,
    indexId,
    limit,
  }: {
    family: CorpusFamily;
    generation: string;
    currentStarts: readonly string[];
    /** Only these entities; null for the whole generation. */
    entityIds: readonly string[] | null;
    /** Only states desired on this index; null for every index. */
    indexId: string | null;
    limit: number;
  },
) =>
  await tx
    .select({ entityId: corpusIndexProjectionStates.entityId })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        corpusIndexProjectionIsBlocked(corpusIndexProjectionStates.workStatus),
        eq(corpusIndexProjectionStates.lastFailureKind, "canonical_invalid"),
        sql`NOT COALESCE(${sql.join(
          [
            sql`false`,
            ...currentStarts.map(
              (start) =>
                sql`starts_with(${corpusIndexProjectionStates.lastFailureMessage}, ${start})`,
            ),
          ],
          sql` OR `,
        )}, false)`,
        entityIds === null
          ? undefined
          : inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
        indexId === null
          ? undefined
          : eq(corpusIndexProjectionStates.desiredIndexId, indexId),
        sql`NOT ${corpusProjectionStateNamesStalledCopy}`,
      ),
    )
    .orderBy(asc(corpusIndexProjectionStates.entityId))
    .limit(limit)
    .for("update", { skipLocked: true });

/**
 * The desired state of one canonical subject in each of `generations`, its
 * row already locked: what a single-subject writer plans from, the
 * quarantine that blocks its work included. Taken by generation, the order
 * the drain and the repair batches take one entity's states in.
 */
export const lockCorpusProjectionSubjectStates = async (
  tx: Transaction,
  {
    family,
    entityId,
    generations,
  }: { family: CorpusFamily; entityId: string; generations: readonly string[] },
) =>
  await tx
    .select({
      generation: corpusIndexProjectionStates.generation,
      desiredAction: corpusIndexProjectionStates.desiredAction,
      desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
      desiredFingerprint: corpusIndexProjectionStates.desiredFingerprint,
      desiredIndexId: corpusIndexProjectionStates.desiredIndexId,
      workStatus: corpusIndexProjectionStates.workStatus,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
      namesStalledCopy: sql<boolean>`${corpusProjectionStateNamesStalledCopy}`,
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.entityId, entityId),
        inArray(corpusIndexProjectionStates.generation, [...generations]),
      ),
    )
    .orderBy(asc(corpusIndexProjectionStates.generation))
    .limit(generations.length)
    .for("update");

/** Canonical rows precede desired-state rows in the projection lock order. */
export const lockCorpusProjectionRepairStates = async (
  tx: Transaction,
  { family, entityIds, generations }: CorpusProjectionRepairStatesOptions,
) =>
  await tx
    .select({
      ...getColumns(corpusIndexProjectionStates),
      namesStalledCopy: sql<boolean>`${corpusProjectionStateNamesStalledCopy}`,
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        inArray(corpusIndexProjectionStates.generation, [...generations]),
        inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
      ),
    )
    .orderBy(
      asc(corpusIndexProjectionStates.entityId),
      asc(corpusIndexProjectionStates.generation),
    )
    .limit(entityIds.length * generations.length)
    .for("update");
