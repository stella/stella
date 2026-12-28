import { panic } from "better-result";
import { and, asc, eq, gt, inArray, isNotNull, lte, sql } from "drizzle-orm";

import { isUuid } from "@stll/uuid-codec";

import { lifecycleIs } from "@/api/db/literal-comparison";
import {
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readBounded } from "@/api/lib/db/read-bounded";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  CORPUS_INDEX_PROJECTION_FAILURE_KINDS,
  type CorpusIndexProjectionFailureKind,
} from "@/api/lib/legal-search/corpus-index-projection-contract";
import {
  lockRegisteredCorpusProjectionManifestForMutation,
  readRegisteredCorpusProjectionManifestForCleanup,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  CORPUS_PROJECTION_CENSUS_MAX_REVISIONS,
  CORPUS_PROJECTION_DELETE_MAX_REVISIONS,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import {
  corpusProjectionAcceptedAppendCleanupFence,
  corpusProjectionAppendIsPublished,
  corpusProjectionRetiredRevisionRunnableAt,
} from "@/api/lib/legal-search/corpus-index-projection-publish-fence";
import { corpusIndexProjectionIsBlocked } from "@/api/lib/legal-search/corpus-index-projection-sql";
import { revokeCorpusIndexRouteProofTx } from "@/api/lib/legal-search/corpus-index-route-proof-store";
import { logger } from "@/api/lib/observability/logger";
import { brandValidatedCorpusIndexProjectionIntentId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

type ProjectionRevision = SafeId<"corpusIndexProjectionIntent">;

export type AppliedCorpusProjectionCensusCandidate = {
  entityId: string;
  revision: ProjectionRevision;
  expectedDocumentCount: number;
};

export type SettledCorpusProjectionCensusCandidate = {
  revision: ProjectionRevision;
};

export type CorpusProjectionCensusPage<TCandidate> = {
  candidates: TCandidate[];
  nextCursor: string | null;
  complete: boolean;
};

type CorpusProjectionCensusPageOptions = {
  family: CorpusFamily;
  generation: string;
  indexId: string;
  after: string | null;
  /**
   * The last key the walk reads, captured when it began: what sorts after it
   * arrived later and was proven by its own transition, so a walk under
   * inflow still ends. Omitted, the walk runs to the current end.
   */
  through?: string;
  limit: number;
};

const validateCensusPage = ({
  after,
  through,
  limit,
}: Pick<
  CorpusProjectionCensusPageOptions,
  "after" | "through" | "limit"
>): void => {
  if (through !== undefined && !isUuid(through)) {
    panic("Corpus projection census bound must be a UUID");
  }
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > CORPUS_PROJECTION_CENSUS_MAX_REVISIONS
  ) {
    panic(
      `Corpus projection census page size must be an integer from 1 to ${CORPUS_PROJECTION_CENSUS_MAX_REVISIONS}`,
    );
  }
  if (after !== null && !isUuid(after)) {
    panic("Corpus projection census cursor must be a UUID");
  }
};

const censusPage = <TCandidate extends { revision: string }>(
  candidates: TCandidate[],
  limit: number,
  cursor: (candidate: TCandidate) => string,
): CorpusProjectionCensusPage<TCandidate> => ({
  candidates,
  nextCursor:
    candidates.length === 0
      ? null
      : cursor(
          candidates.at(-1) ?? panic("Lost corpus projection census cursor"),
        ),
  complete: candidates.length < limit,
});

const requireAppliedCandidateDocumentCount = ({
  entityId,
  revision,
  expectedDocumentCount,
}: {
  entityId: string;
  revision: ProjectionRevision;
  expectedDocumentCount: number | null;
}): AppliedCorpusProjectionCensusCandidate => {
  if (expectedDocumentCount === null) {
    return panic(
      `Applied projection has no expected document count: ${revision}`,
    );
  }
  return { entityId, revision, expectedDocumentCount };
};

/**
 * Bounded authoritative revisions that the engine must currently contain.
 * A revision the engine has accepted but not yet published is not one of
 * them: reading it now would report a queued append as drift.
 */
export const readAppliedCorpusProjectionCensusPageTx = async (
  tx: Transaction,
  options: CorpusProjectionCensusPageOptions,
): Promise<
  CorpusProjectionCensusPage<AppliedCorpusProjectionCensusCandidate>
> => {
  validateCensusPage(options);
  const manifest = await readRegisteredCorpusProjectionManifestForCleanup(
    tx,
    options.family,
    options.generation,
  );
  const candidates = await tx
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      revision: corpusIndexProjectionIntents.id,
      expectedDocumentCount: corpusIndexProjectionIntents.expectedDocumentCount,
    })
    .from(corpusIndexProjectionStates)
    .innerJoin(
      corpusIndexProjectionIntents,
      eq(
        corpusIndexProjectionIntents.id,
        corpusIndexProjectionStates.appliedRevision,
      ),
    )
    .where(
      and(
        eq(corpusIndexProjectionStates.family, options.family),
        eq(corpusIndexProjectionStates.generation, options.generation),
        lifecycleIs(corpusIndexProjectionStates.appliedAction, "upsert"),
        eq(corpusIndexProjectionStates.appliedIndexId, options.indexId),
        isNotNull(corpusIndexProjectionStates.appliedRevision),
        lifecycleIs(corpusIndexProjectionIntents.status, "applied"),
        corpusProjectionAppendIsPublished(manifest),
        options.after === null
          ? undefined
          : gt(corpusIndexProjectionStates.entityId, options.after),
        options.through === undefined
          ? undefined
          : lte(corpusIndexProjectionStates.entityId, options.through),
      ),
    )
    .orderBy(asc(corpusIndexProjectionStates.entityId))
    .limit(options.limit);
  return censusPage(
    candidates.map(requireAppliedCandidateDocumentCount),
    options.limit,
    ({ entityId }) => entityId,
  );
};

type RevalidateAppliedCorpusProjectionCensusOptions = {
  family: CorpusFamily;
  generation: string;
  indexId: string;
  revisions: readonly ProjectionRevision[];
};

/** Re-read exact applied identities after the engine observation. */
export const revalidateAppliedCorpusProjectionCensusTx = async (
  tx: Transaction,
  options: RevalidateAppliedCorpusProjectionCensusOptions,
): Promise<AppliedCorpusProjectionCensusCandidate[]> => {
  if (
    options.revisions.length === 0 ||
    options.revisions.length > CORPUS_PROJECTION_CENSUS_MAX_REVISIONS
  ) {
    return panic("Corpus projection census revalidation batch is invalid");
  }
  const candidates = await tx
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      revision: corpusIndexProjectionIntents.id,
      expectedDocumentCount: corpusIndexProjectionIntents.expectedDocumentCount,
    })
    .from(corpusIndexProjectionStates)
    .innerJoin(
      corpusIndexProjectionIntents,
      eq(
        corpusIndexProjectionIntents.id,
        corpusIndexProjectionStates.appliedRevision,
      ),
    )
    .where(
      and(
        eq(corpusIndexProjectionStates.family, options.family),
        eq(corpusIndexProjectionStates.generation, options.generation),
        lifecycleIs(corpusIndexProjectionStates.appliedAction, "upsert"),
        eq(corpusIndexProjectionStates.appliedIndexId, options.indexId),
        inArray(corpusIndexProjectionIntents.id, options.revisions),
        lifecycleIs(corpusIndexProjectionIntents.status, "applied"),
      ),
    )
    .orderBy(asc(corpusIndexProjectionStates.entityId))
    .limit(options.revisions.length);
  return candidates.map(requireAppliedCandidateDocumentCount);
};

type RepairAppliedCorpusProjectionDriftOptions = {
  family: CorpusFamily;
  generation: string;
  indexId: string;
  revisions: readonly ProjectionRevision[];
  testNow?: Date;
};

/**
 * Fence still-authoritative broken revisions into exact cleanup and stop
 * serving them. The state is marked `repair_scheduled` first because the
 * intent guard admits retiring a revision at its own desired epoch only for
 * that state; it is un-named last because the state guard admits that only
 * once the revision has left `applied`.
 */
export const repairAppliedCorpusProjectionDriftTx = async (
  tx: Transaction,
  options: RepairAppliedCorpusProjectionDriftOptions,
): Promise<number> => {
  if (
    options.revisions.length === 0 ||
    options.revisions.length > CORPUS_PROJECTION_DELETE_MAX_REVISIONS
  ) {
    return panic("Corpus projection census repair batch is invalid");
  }
  const manifest = await lockRegisteredCorpusProjectionManifestForMutation(
    tx,
    options.family,
    options.generation,
  );
  const candidates = await tx
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      revision: corpusIndexProjectionIntents.id,
    })
    .from(corpusIndexProjectionStates)
    .innerJoin(
      corpusIndexProjectionIntents,
      eq(
        corpusIndexProjectionIntents.id,
        corpusIndexProjectionStates.appliedRevision,
      ),
    )
    .where(
      and(
        eq(corpusIndexProjectionStates.family, options.family),
        eq(corpusIndexProjectionStates.generation, options.generation),
        lifecycleIs(corpusIndexProjectionStates.appliedAction, "upsert"),
        eq(corpusIndexProjectionStates.appliedIndexId, options.indexId),
        inArray(corpusIndexProjectionIntents.id, options.revisions),
        lifecycleIs(corpusIndexProjectionIntents.status, "applied"),
      ),
    )
    .orderBy(asc(corpusIndexProjectionStates.entityId))
    .limit(options.revisions.length)
    .for("update", { of: corpusIndexProjectionStates });
  if (candidates.length === 0) {
    return 0;
  }
  const revisions = candidates.map(({ revision }) => revision);
  await tx
    .select({ id: corpusIndexProjectionIntents.id })
    .from(corpusIndexProjectionIntents)
    .where(inArray(corpusIndexProjectionIntents.id, revisions))
    .orderBy(asc(corpusIndexProjectionIntents.id))
    .limit(revisions.length)
    .for("update");
  const repairAt = options.testNow ?? sql<Date>`clock_timestamp()`;
  const scheduled = await tx
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: "repair_scheduled",
      retryNotBefore: null,
      failureAttempts: 0,
      noProgressAttempts: 0,
      lastFailureKind: null,
      lastFailureMessage: null,
      updatedAt: repairAt,
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.family, options.family),
        eq(corpusIndexProjectionStates.generation, options.generation),
        inArray(corpusIndexProjectionStates.appliedRevision, revisions),
      ),
    )
    .returning({ entityId: corpusIndexProjectionStates.entityId });
  const retired = await tx
    .update(corpusIndexProjectionIntents)
    .set({
      status: "cleanup_pending",
      ...corpusProjectionAcceptedAppendCleanupFence(manifest, repairAt),
      lastError: "applied census observed engine drift",
      updatedAt: repairAt,
    })
    .where(
      and(
        inArray(corpusIndexProjectionIntents.id, revisions),
        lifecycleIs(corpusIndexProjectionIntents.status, "applied"),
      ),
    )
    .returning({ id: corpusIndexProjectionIntents.id });
  // The copy is drift, so the state stops naming it and becomes a first
  // append: it needs work until a re-append lands, whatever a failed attempt
  // charges short of `blocked`. Where hits carry their revision the re-append
  // runs beside the retired revision's delete and the state is runnable now;
  // otherwise it waits for that revision to settle and is queued for the
  // instant it can have (`corpusProjectionRetiredRevisionRunnableAt`).
  // audit: skip - applied-state bookkeeping on the derived public corpus projection
  const unnamed = await tx
    .update(corpusIndexProjectionStates)
    .set({
      appliedAction: null,
      appliedEpoch: null,
      appliedRevision: null,
      appliedFingerprint: null,
      appliedIndexId: null,
      appliedAt: null,
      updatedAt: corpusProjectionRetiredRevisionRunnableAt(
        manifest,
        corpusIndexProjectionStates.appliedRevision,
        repairAt,
      ),
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.family, options.family),
        eq(corpusIndexProjectionStates.generation, options.generation),
        inArray(corpusIndexProjectionStates.appliedRevision, revisions),
      ),
    )
    .returning({ entityId: corpusIndexProjectionStates.entityId });
  if (
    scheduled.length !== candidates.length ||
    retired.length !== candidates.length ||
    unnamed.length !== candidates.length
  ) {
    return panic("Corpus projection census repair lost its state fence");
  }
  // The route held a copy other than PostgreSQL's record, so whatever proved
  // it no longer does; only a pass started after this repair proves it again.
  await revokeCorpusIndexRouteProofTx(
    tx,
    {
      family: options.family,
      generation: options.generation,
      indexId: options.indexId,
    },
    "present_drift",
  );
  logger.info("corpus_projection.repair_pending_reappend", {
    family: options.family,
    generation: options.generation,
    index: options.indexId,
    revisions: unnamed.length,
  });
  return retired.length;
};

type CorpusProjectionCensusScope = Pick<
  CorpusProjectionCensusPageOptions,
  "family" | "generation"
>;

/**
 * The generation's blocked states by failure kind, every kind named, so a
 * kind nothing blocks reads as 0 rather than missing. Reads the blocked
 * states' partial index, never the generation.
 */
export const countBlockedCorpusProjectionStatesTx = async (
  tx: Transaction,
  { family, generation }: CorpusProjectionCensusScope,
): Promise<{ kind: CorpusIndexProjectionFailureKind; count: number }[]> => {
  const states = corpusIndexProjectionStates;
  // One row per failure kind, and one for a blocked state that names none,
  // which the check below refuses.
  const read = await readBounded(
    tx
      .select({
        kind: states.lastFailureKind,
        count: sql<number>`count(*)::int`,
      })
      .from(states)
      .where(
        and(
          eq(states.family, family),
          eq(states.generation, generation),
          corpusIndexProjectionIsBlocked(states.workStatus),
        ),
      )
      .groupBy(states.lastFailureKind),
    CORPUS_INDEX_PROJECTION_FAILURE_KINDS.length + 1,
  );
  if (read.type === "overflow") {
    return panic(
      `Blocked projection failure kinds outnumber the known kinds: ${family}/${generation}`,
    );
  }
  const { rows } = read;
  if (rows.some(({ kind }) => kind === null)) {
    return panic(
      `Blocked projection has no failure kind: ${family}/${generation}`,
    );
  }
  const byKind = new Map(rows.map(({ kind, count }) => [kind, count]));
  return CORPUS_INDEX_PROJECTION_FAILURE_KINDS.map((kind) => ({
    kind,
    count: byKind.get(kind) ?? 0,
  }));
};

/** What a generation's stalled cleanups hold back. */
export type StalledCleanupCorpusProjectionCensus = {
  /**
   * The states that name a copy whose cleanup stalled: every canonical upsert
   * of them is held (`holdStalledCleanupStatesTx`) until an operator requeues
   * the stall, so the count is the hold's size, whether or not a write was
   * held yet. A held write leaves no mark of its own: the state keeps the
   * desired tuple it had.
   */
  heldStates: number;
  /**
   * Every `cleanup_stalled` revision of the generation, named by a state or
   * not. An erasure written over a stalled copy stops naming it, so the copy
   * leaves `heldStates` while it still waits in the engine, and its erasure
   * applies only once an operator requeues it. Any count above zero calls
   * for `requeue-stalled-cleanup --apply`.
   */
  stalledCleanupIntents: number;
};

/**
 * The generation's stalled cleanups and the states they hold, in one read.
 * Walks the stalled revisions by status (the intents' work index leads with
 * family, generation and status), never the generation's states: each
 * revision names at most one state, by the unique applied revision.
 */
export const countStalledCleanupCorpusProjectionTx = async (
  tx: Transaction,
  { family, generation }: CorpusProjectionCensusScope,
): Promise<StalledCleanupCorpusProjectionCensus> => {
  const intents = corpusIndexProjectionIntents;
  const states = corpusIndexProjectionStates;
  const read = await readBounded(
    tx
      .select({
        heldStates: sql<number>`count(${states.entityId})::int`,
        stalledCleanupIntents: sql<number>`count(*)::int`,
      })
      .from(intents)
      .leftJoin(states, eq(states.appliedRevision, intents.id))
      .where(
        and(
          eq(intents.family, family),
          eq(intents.generation, generation),
          lifecycleIs(intents.status, "cleanup_stalled"),
        ),
      ),
    1,
  );
  if (read.type === "overflow") {
    return panic(
      `Stalled-cleanup census read more than one row: ${family}/${generation}`,
    );
  }
  const row = read.rows.at(0);
  return {
    heldStates: row?.heldStates ?? 0,
    stalledCleanupIntents: row?.stalledCleanupIntents ?? 0,
  };
};

/**
 * Every index a full census of the generation covers: each index an applied
 * projection names, and each index a settled or withdrawn revision was
 * written to. A loose index scan over each census index reads one row per
 * distinct index id, never the generation; the partial-index predicates are
 * spelled as literals so the planner can match them.
 */
export const readCorpusProjectionCensusIndexIdsTx = async (
  tx: Transaction,
  { family, generation }: CorpusProjectionCensusScope,
): Promise<string[]> => {
  const states = corpusIndexProjectionStates;
  const intents = corpusIndexProjectionIntents;
  const appliedScope = sql`${states.family} = ${family}
    AND ${states.generation} = ${generation}
    AND ${states.appliedAction} = 'upsert'
    AND ${states.appliedRevision} IS NOT NULL`;
  const settledScope = sql`${intents.family} = ${family}
    AND ${intents.generation} = ${generation}
    AND ${intents.status} = 'settled'`;
  const withdrawnScope = sql`${intents.family} = ${family}
    AND ${intents.generation} = ${generation}
    AND ${intents.status} = 'withdrawn'`;
  const result: unknown = await tx.execute(sql`
    WITH RECURSIVE applied_index(index_id) AS (
      (
        SELECT ${states.appliedIndexId} FROM ${states}
        WHERE ${appliedScope}
        ORDER BY ${states.appliedIndexId}
        LIMIT 1
      )
      UNION ALL
      SELECT (
        SELECT ${states.appliedIndexId} FROM ${states}
        WHERE ${appliedScope}
          AND ${states.appliedIndexId} > applied_index.index_id
        ORDER BY ${states.appliedIndexId}
        LIMIT 1
      )
      FROM applied_index
      WHERE applied_index.index_id IS NOT NULL
    ),
    settled_index(index_id) AS (
      (
        SELECT ${intents.indexId} FROM ${intents}
        WHERE ${settledScope}
        ORDER BY ${intents.indexId}
        LIMIT 1
      )
      UNION ALL
      SELECT (
        SELECT ${intents.indexId} FROM ${intents}
        WHERE ${settledScope}
          AND ${intents.indexId} > settled_index.index_id
        ORDER BY ${intents.indexId}
        LIMIT 1
      )
      FROM settled_index
      WHERE settled_index.index_id IS NOT NULL
    ),
    withdrawn_index(index_id) AS (
      (
        SELECT ${intents.indexId} FROM ${intents}
        WHERE ${withdrawnScope}
        ORDER BY ${intents.indexId}
        LIMIT 1
      )
      UNION ALL
      SELECT (
        SELECT ${intents.indexId} FROM ${intents}
        WHERE ${withdrawnScope}
          AND ${intents.indexId} > withdrawn_index.index_id
        ORDER BY ${intents.indexId}
        LIMIT 1
      )
      FROM withdrawn_index
      WHERE withdrawn_index.index_id IS NOT NULL
    )
    SELECT index_id AS "indexId" FROM applied_index WHERE index_id IS NOT NULL
    UNION
    SELECT index_id AS "indexId" FROM settled_index WHERE index_id IS NOT NULL
    UNION
    SELECT index_id AS "indexId" FROM withdrawn_index WHERE index_id IS NOT NULL
    ORDER BY "indexId"
  `);
  return executedRows(result).map((row) =>
    isRecord(row) && typeof row["indexId"] === "string"
      ? row["indexId"]
      : panic("Corpus projection census index probe returned malformed row"),
  );
};

/**
 * Bounded revisions that the engine must no longer contain: settled ones,
 * whose delete was proven, and withdrawn ones, which an exact census found
 * empty once their offline indexer had ended. One page in revision order over
 * both: each status is read in order from its own partial index, never the
 * other's history, and the two ordered reads merge.
 */
export const readSettledCorpusProjectionCensusPageTx = async (
  tx: Transaction,
  options: CorpusProjectionCensusPageOptions,
): Promise<
  CorpusProjectionCensusPage<SettledCorpusProjectionCensusCandidate>
> => {
  validateCensusPage(options);
  await readRegisteredCorpusProjectionManifestForCleanup(
    tx,
    options.family,
    options.generation,
  );
  const afterRevision =
    options.after === null
      ? null
      : (brandValidatedCorpusIndexProjectionIntentId(options.after) ??
        panic("Lost validated corpus projection census cursor"));
  const throughRevision =
    options.through === undefined
      ? null
      : (brandValidatedCorpusIndexProjectionIntentId(options.through) ??
        panic("Lost validated corpus projection census bound"));
  const absentWith = (status: "settled" | "withdrawn") =>
    tx
      .select({ revision: corpusIndexProjectionIntents.id })
      .from(corpusIndexProjectionIntents)
      .where(
        and(
          eq(corpusIndexProjectionIntents.family, options.family),
          eq(corpusIndexProjectionIntents.generation, options.generation),
          eq(corpusIndexProjectionIntents.indexId, options.indexId),
          lifecycleIs(corpusIndexProjectionIntents.status, status),
          afterRevision === null
            ? undefined
            : gt(corpusIndexProjectionIntents.id, afterRevision),
          throughRevision === null
            ? undefined
            : lte(corpusIndexProjectionIntents.id, throughRevision),
        ),
      )
      .orderBy(asc(corpusIndexProjectionIntents.id))
      .limit(options.limit);
  const [settled, withdrawn] = [
    await absentWith("settled"),
    await absentWith("withdrawn"),
  ];
  // Lowercase hex UUIDs order as strings exactly as PostgreSQL orders them,
  // so the merged page continues where the cursor says. A revision has one
  // status, so the two reads never share one.
  const candidates = [...settled, ...withdrawn]
    .toSorted((left, right) => (left.revision < right.revision ? -1 : 1))
    .slice(0, options.limit);
  return censusPage(candidates, options.limit, ({ revision }) => revision);
};
