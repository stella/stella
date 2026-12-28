import { panic } from "better-result";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";

import {
  lifecycleIn,
  lifecycleIs,
  lifecycleIsNot,
} from "@/api/db/literal-comparison";
import {
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  lockRegisteredCorpusProjectionManifestForMutation,
  retireReplacedQueryOnlyCopiesTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  corpusProjectionAcceptedAppendCleanupFence,
  corpusProjectionAppendPublishBarrier,
} from "@/api/lib/legal-search/corpus-index-projection-publish-fence";
import {
  CORPUS_PROJECTION_GENERATION_SCOPE,
  type CorpusProjectionScopedWorkOptions,
  entityIdsForCorpusProjectionWorkScope,
} from "@/api/lib/legal-search/corpus-index-projection-scope";
import {
  corpusIndexProjectionErasureIsPending,
  corpusIndexProjectionIntentIsOutstanding,
  corpusIndexProjectionProducesAppend,
} from "@/api/lib/legal-search/corpus-index-projection-sql";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

const CORPUS_PROJECTION_ERASURE_MAX_BATCH_SIZE = 256;
export const CORPUS_PROJECTION_ERASURE_MAX_REVISIONS = 1024;

type ProjectionIntentId = SafeId<"corpusIndexProjectionIntent">;

type AdvanceCorpusProjectionErasuresOptions<Family extends CorpusFamily> =
  CorpusProjectionScopedWorkOptions<Family> & {
    generation: string;
    limit: number;
    testNow?: Date;
  };

export type AdvanceCorpusProjectionErasuresResult = {
  claimedCount: number;
  cancelledRevisions: ProjectionIntentId[];
  scheduledRevisions: ProjectionIntentId[];
  appliedEntityIds: string[];
  /**
   * Entities whose replaced copy this turn retired, so the replacement is
   * appended once its delete lands (`retireReplacedQueryOnlyCopiesTx`).
   */
  retiredEntityIds: string[];
};

const validateLimit = (limit: number): number => {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > CORPUS_PROJECTION_ERASURE_MAX_BATCH_SIZE
  ) {
    return panic(
      `Corpus projection erasure batch size must be an integer from 1 to ${CORPUS_PROJECTION_ERASURE_MAX_BATCH_SIZE}`,
    );
  }
  return limit;
};

type CorpusProjectionErasureClaimOptions = {
  family: CorpusFamily;
  generation: string;
  limit: number;
  scopedEntityIds: readonly string[] | null;
};

/**
 * The erasure claim read. Exported so the plan guard explains the exact
 * statement the erasure cycle issues rather than a copy of it.
 */
export const corpusProjectionErasureClaimQuery = (
  tx: Transaction,
  {
    family,
    generation,
    limit,
    scopedEntityIds,
  }: CorpusProjectionErasureClaimOptions,
) =>
  tx
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        scopedEntityIds === null
          ? undefined
          : inArray(corpusIndexProjectionStates.entityId, scopedEntityIds),
        corpusIndexProjectionErasureIsPending(corpusIndexProjectionStates),
      ),
    )
    .orderBy(
      asc(corpusIndexProjectionStates.updatedAt),
      asc(corpusIndexProjectionStates.entityId),
    )
    .limit(limit)
    .for("update", {
      of: corpusIndexProjectionStates,
      skipLocked: true,
    });

/**
 * The revisions a claimed erasure fences: every append-producing revision of
 * the claimed entities up to their desired epoch. Exported so the plan guard
 * explains the exact statement the erasure cycle issues.
 *
 * The status test is the append-epoch index's own predicate, written as
 * literals (`corpusIndexProjectionProducesAppend`): a bound status list leaves
 * a generic plan nothing to prove that partial index from, and the read falls
 * back to the entity index, which holds every revision an entity ever had.
 */
export const corpusProjectionErasureRevisionsQuery = (
  tx: Transaction,
  {
    family,
    generation,
    entityIds,
    limit,
  }: {
    family: CorpusFamily;
    generation: string;
    entityIds: readonly string[];
    limit: number;
  },
) =>
  tx
    .select({
      id: corpusIndexProjectionIntents.id,
      status: corpusIndexProjectionIntents.status,
      appendStartedAt: corpusIndexProjectionIntents.appendStartedAt,
    })
    .from(corpusIndexProjectionIntents)
    .innerJoin(
      corpusIndexProjectionStates,
      and(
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
      ),
    )
    .where(
      and(
        eq(corpusIndexProjectionIntents.family, family),
        eq(corpusIndexProjectionIntents.generation, generation),
        inArray(corpusIndexProjectionIntents.entityId, entityIds),
        sql`${corpusIndexProjectionIntents.epoch} <= ${corpusIndexProjectionStates.desiredEpoch}`,
        corpusIndexProjectionProducesAppend(
          corpusIndexProjectionIntents.status,
        ),
      ),
    )
    .orderBy(asc(corpusIndexProjectionIntents.id))
    .limit(limit)
    .for("update", { of: corpusIndexProjectionIntents });

/**
 * Fence every pre-erasure append, then mark erasure applied only after each
 * exact revision is terminal. Engine I/O happens in the separate cleanup
 * phase; this transaction only advances durable state.
 *
 * The same turn erases the copies a `query_only` generation's replacements
 * wait behind (`retireReplacedQueryOnlyCopiesTx`), up to `limit` more states
 * and before this turn's cleanup, so their deletes go out in it. The two
 * claims never meet: one takes states that desire an erasure, the other
 * states that desire an upsert.
 */
export const advanceCorpusProjectionErasuresTx = async <
  Family extends CorpusFamily,
>(
  tx: Transaction,
  {
    family,
    generation,
    limit: requestedLimit,
    scope = CORPUS_PROJECTION_GENERATION_SCOPE,
    testNow,
  }: AdvanceCorpusProjectionErasuresOptions<Family>,
): Promise<AdvanceCorpusProjectionErasuresResult> => {
  const limit = validateLimit(requestedLimit);
  const scopedEntityIds = entityIdsForCorpusProjectionWorkScope(scope);
  const manifest = await lockRegisteredCorpusProjectionManifestForMutation(
    tx,
    family,
    generation,
  );
  const retiredEntityIds = await retireReplacedQueryOnlyCopiesTx(tx, {
    manifest,
    limit,
    scopedEntityIds,
    ...(testNow === undefined ? {} : { testNow }),
  });
  const states = await corpusProjectionErasureClaimQuery(tx, {
    family,
    generation,
    limit,
    scopedEntityIds,
  });
  if (states.length === 0) {
    return {
      claimedCount: 0,
      cancelledRevisions: [],
      scheduledRevisions: [],
      appliedEntityIds: [],
      retiredEntityIds,
    };
  }
  const entityIds = states.map(({ entityId }) => entityId);
  const intents = await corpusProjectionErasureRevisionsQuery(tx, {
    family,
    generation,
    entityIds,
    limit: CORPUS_PROJECTION_ERASURE_MAX_REVISIONS,
  });

  const transitionAt = testNow ?? sql<Date>`clock_timestamp()`;

  // Every inspected state advances to the tail of the durable pending queue.
  // Cleanup-owned rows therefore cannot make a fixed old prefix hide later
  // erasures, while each transaction still examines at most `limit` rows.
  await tx
    .update(corpusIndexProjectionStates)
    .set({ updatedAt: transitionAt })
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        inArray(corpusIndexProjectionStates.entityId, entityIds),
      ),
    );

  const reserved = intents.filter(({ status }) => status === "reserved");
  if (reserved.length > 0) {
    await tx
      .update(corpusIndexProjectionIntents)
      .set({
        status: "cancelled",
        leaseToken: null,
        leaseExpiresAt: null,
        cancelledAt: transitionAt,
        lastError: "projection reservation cancelled by erasure",
        updatedAt: transitionAt,
      })
      .where(
        and(
          inArray(
            corpusIndexProjectionIntents.id,
            reserved.map(({ id }) => id),
          ),
          lifecycleIs(corpusIndexProjectionIntents.status, "reserved"),
        ),
      );
  }

  const unknownAppends = intents.filter(
    ({ status }) => status === "append_started",
  );
  if (unknownAppends.length > 0) {
    const barriers = unknownAppends.map(({ id, appendStartedAt }) => {
      if (appendStartedAt === null) {
        return panic(`Append-started projection intent has no start: ${id}`);
      }
      return {
        id,
        barrier: corpusProjectionAppendPublishBarrier(
          { type: "unknown", appendStartedAt },
          manifest,
        ),
      };
    });
    const barrierSql = sqlCaseFragment({
      operand: sql`${corpusIndexProjectionIntents.id}`,
      branches: barriers.map(
        ({ id, barrier }) => sql`WHEN ${id} THEN ${barrier}::timestamptz`,
      ),
      fallback: sql`${corpusIndexProjectionIntents.appendPublishBarrierAt}`,
    });
    await tx
      .update(corpusIndexProjectionIntents)
      .set({
        status: "cleanup_pending",
        leaseToken: null,
        leaseExpiresAt: null,
        appendPublishBarrierAt: barrierSql,
        cleanupNotBefore: barrierSql,
        lastError: "projection append fenced by erasure",
        updatedAt: transitionAt,
      })
      .where(
        and(
          inArray(
            corpusIndexProjectionIntents.id,
            unknownAppends.map(({ id }) => id),
          ),
          lifecycleIs(corpusIndexProjectionIntents.status, "append_started"),
        ),
      );
  }

  const knownAppends = intents.filter(
    ({ status }) => status === "append_committed" || status === "applied",
  );
  if (knownAppends.length > 0) {
    await tx
      .update(corpusIndexProjectionIntents)
      .set({
        status: "cleanup_pending",
        leaseToken: null,
        leaseExpiresAt: null,
        ...corpusProjectionAcceptedAppendCleanupFence(manifest, transitionAt),
        lastError: "projection revision scheduled by erasure",
        updatedAt: transitionAt,
      })
      .where(
        and(
          inArray(
            corpusIndexProjectionIntents.id,
            knownAppends.map(({ id }) => id),
          ),
          lifecycleIn(corpusIndexProjectionIntents.status, [
            "append_committed",
            "applied",
          ]),
        ),
      );
  }

  // Stop naming the copy now that it has left `applied`, whatever is still
  // outstanding: an erasure undone before its delete lands must append anew,
  // never be served the pre-erasure copy again. This also un-names states an
  // earlier release left naming a revision under a desired erasure, since
  // every such state is still erase-pending and so reaches this claim. A
  // revision past the fencing cap stays `applied` and named until a later
  // turn fences it; readers do not show it, its state desiring an erasure.
  // audit: skip - applied-state bookkeeping on the derived public corpus projection
  await tx
    .update(corpusIndexProjectionStates)
    .set({
      appliedAction: null,
      appliedEpoch: null,
      appliedRevision: null,
      appliedFingerprint: null,
      appliedIndexId: null,
      appliedAt: null,
      updatedAt: transitionAt,
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        inArray(corpusIndexProjectionStates.entityId, entityIds),
        lifecycleIs(corpusIndexProjectionStates.desiredAction, "erase"),
        lifecycleIs(corpusIndexProjectionStates.appliedAction, "upsert"),
        sql`EXISTS (
          SELECT 1
          FROM ${corpusIndexProjectionIntents} named
          WHERE named.id = ${corpusIndexProjectionStates.appliedRevision}
            AND named.status <> 'applied'
        )`,
      ),
    );

  const applied = await tx
    .update(corpusIndexProjectionStates)
    .set({
      appliedAction: "erase",
      appliedEpoch: sql`${corpusIndexProjectionStates.desiredEpoch}`,
      appliedRevision: null,
      appliedFingerprint: null,
      appliedIndexId: null,
      appliedAt: transitionAt,
      updatedAt: transitionAt,
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        inArray(corpusIndexProjectionStates.entityId, entityIds),
        lifecycleIs(corpusIndexProjectionStates.desiredAction, "erase"),
        sql`NOT EXISTS (
          SELECT 1
          FROM ${corpusIndexProjectionIntents} outstanding
          WHERE outstanding.family = ${corpusIndexProjectionStates.family}
            AND outstanding.generation = ${corpusIndexProjectionStates.generation}
            AND outstanding.entity_id = ${corpusIndexProjectionStates.entityId}
            AND outstanding.epoch <= ${corpusIndexProjectionStates.desiredEpoch}
            AND ${corpusIndexProjectionIntentIsOutstanding(sql`outstanding.status`)}
        )`,
      ),
    )
    .returning({ entityId: corpusIndexProjectionStates.entityId });

  return {
    claimedCount: states.length,
    cancelledRevisions: reserved.map(({ id }) => id),
    scheduledRevisions: [...unknownAppends, ...knownAppends].map(
      ({ id }) => id,
    ),
    appliedEntityIds: applied.map(({ entityId }) => entityId),
    retiredEntityIds,
  };
};

/** Removal is complete only after every registered generation has settled its erasure. */
export const corpusProjectionRemovalIsPendingTx = async (
  tx: Transaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<boolean> => {
  if (decisionIds.length === 0) {
    return false;
  }
  const generations = tx
    .select({ generation: corpusIndexGenerations.generation })
    .from(corpusIndexGenerations)
    .where(eq(corpusIndexGenerations.family, "case_law"));
  const state = (
    await tx
      .select({ id: corpusIndexProjectionStates.entityId })
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.family, "case_law"),
          inArray(corpusIndexProjectionStates.generation, generations),
          inArray(corpusIndexProjectionStates.entityId, decisionIds),
          or(
            lifecycleIsNot(corpusIndexProjectionStates.desiredAction, "erase"),
            corpusIndexProjectionErasureIsPending(corpusIndexProjectionStates),
          ),
        ),
      )
      .limit(1)
  ).at(0);
  if (state !== undefined) {
    return true;
  }
  const intent = (
    await tx
      .select({ id: corpusIndexProjectionIntents.id })
      .from(corpusIndexProjectionIntents)
      .where(
        and(
          eq(corpusIndexProjectionIntents.family, "case_law"),
          inArray(corpusIndexProjectionIntents.generation, generations),
          inArray(corpusIndexProjectionIntents.entityId, decisionIds),
          corpusIndexProjectionIntentIsOutstanding(
            corpusIndexProjectionIntents.status,
          ),
        ),
      )
      .limit(1)
  ).at(0);
  return intent !== undefined;
};
