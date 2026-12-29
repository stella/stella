/**
 * A new revision appended beside an older one whose exact delete is still in
 * flight, over the real stores and their database guards, a fake engine that
 * applies a delete only once its split matures, and the flip fixture's v7 / v10
 * pair (`tests/helpers/corpus-flip-fixture.ts`): v10's hits carry their
 * revision, v7's do not.
 *
 * - v10 reserves and appends the entity while the old revision's delete waits
 *   on an immature split, so the entity is served again at once; v7 waits for
 *   that delete to settle.
 * - The old delete names only its own revision: it removes the old copy and
 *   never the new one, and settling it leaves the new revision's applied
 *   state as it was.
 * - Parity counts the entity as shown, and the route proof is not revoked.
 * - An erasure during the overlap still waits for every revision.
 */
import { panic, Result } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisions,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  corpusIndexRouteProofs,
} from "@/api/db/schema";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { corpusProjectionAppendHold } from "@/api/lib/db/aggregate-lock/corpus-projection";
import type {
  CorpusIndexDeleteSettlement,
  CorpusIndexSettlementSplit,
} from "@/api/lib/legal-search/corpus-index-client";
import { readCorpusIndexFlipParity } from "@/api/lib/legal-search/corpus-index-flip-parity";
import {
  CORPUS_INDEX_MANIFESTS,
  type CorpusRevisionRetrieval,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { censusSettledCorpusProjections } from "@/api/lib/legal-search/corpus-index-projection-census";
import { repairAppliedCorpusProjectionDriftTx } from "@/api/lib/legal-search/corpus-index-projection-census-store";
import {
  claimCorpusProjectionCleanupSettlementTx,
  claimCorpusProjectionCleanupTx,
  CorpusProjectionCleanupSettlementProof,
  recordCorpusProjectionDeleteTx,
  releaseCorpusProjectionCleanupSettlementTx,
  reopenCorpusProjectionCleanupTx,
  settleCorpusProjectionCleanupTx,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import {
  CORPUS_INDEX_APPEND_MAX_DELETING_REVISIONS,
  CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES,
  CORPUS_INDEX_INTENT_APPEND_GATE,
  CORPUS_INDEX_INTENT_STATUSES,
  type CorpusIndexAppendHold,
  type CorpusIndexIntentStatus,
} from "@/api/lib/legal-search/corpus-index-projection-contract";
import { coalescedCorpusProjectionDeleteBatch } from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import {
  deleteCorpusProjectionRevisions,
  proveCorpusProjectionRevisionsPresent,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import { advanceCorpusProjectionErasuresTx } from "@/api/lib/legal-search/corpus-index-projection-erasure-store";
import {
  drainCorpusProjectionProofs,
  executeCorpusProjectionProofCycle,
} from "@/api/lib/legal-search/corpus-index-projection-prover";
import { createCorpusProjectionPublicationLog } from "@/api/lib/legal-search/corpus-index-projection-publication";
import {
  CORPUS_PROJECTION_REPLACED_COPY_READ_GRACE_MS,
  corpusProjectionUnknownAppendCleanupNotBefore,
} from "@/api/lib/legal-search/corpus-index-projection-publish-fence";
import { CORPUS_PROJECTION_GENERATION_SCOPE } from "@/api/lib/legal-search/corpus-index-projection-scope";
import {
  corpusIndexProjectionAppendGateIsClear,
  corpusIndexProjectionAppendHold,
  type CorpusProjectionAppendGateOptions,
} from "@/api/lib/legal-search/corpus-index-projection-sql";
import {
  abandonCorpusProjectionAppendTx,
  CORPUS_PROJECTION_LEASE_MAX_MS,
  type CorpusProjectionIntentLease,
  proveAcceptedCorpusProjectionAppendsTx,
  recordAcceptedCorpusProjectionAppendsTx,
  reserveCorpusProjectionIntentsTx,
  startCorpusProjectionAppendTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { readCorpusIndexRouteProofsTx } from "@/api/lib/legal-search/corpus-index-route-proof-store";
import {
  caseLawUnsettledDeleteHoldsQuery,
  readCaseLawUnsettledDeleteHoldsTx,
} from "@/api/lib/observability/case-law-freshness-metrics";
import {
  createCorpusFlipFixture,
  FLIP_V7 as V7,
  FLIP_V10 as V10,
  flipEntityId as entityId,
  type FlipGeneration as Generation,
  flipRouteOf as routeOf,
} from "@/api/tests/helpers/corpus-flip-fixture";
import { corpusProjectionMigrationDdl } from "@/api/tests/helpers/corpus-projection-migration-ddl";
import {
  caughtUpShardPositions,
  laggingShardPositions,
  proofTimingAt,
  unknownShardPositions,
} from "@/api/tests/helpers/corpus-projection-publication";
import { CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

type ProjectionIntentId = SafeId<"corpusIndexProjectionIntent">;

const V10_MANIFEST = CORPUS_INDEX_MANIFESTS[V10];

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const runInTransaction = async <T>(
  work: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await db.transaction(async (tx) => await work(testTransaction(tx)));

const fixture = createCorpusFlipFixture(runInTransaction);

/** A delete task's metastore instant, well before any split this run lists. */
const DELETE_TASK_CREATED_AT = Temporal.Instant.from("2026-08-25T12:00:00Z");
/** Far enough back that every barrier and backoff of an attempt has passed. */
const ATTEMPT_AGE_MS = 60 * 60_000;
/** Long after anything this file writes: a split listed as immature until then. */
const FAR_FUTURE = Temporal.Instant.from("2100-01-01T00:00:00Z");
const QUEUED_AT = new Date("2026-08-25T00:00:00.000Z");
const fingerprint = (epoch: number) => String(epoch).padStart(64, "0");
const revision = (n: number): ProjectionIntentId =>
  toSafeId<"corpusIndexProjectionIntent">(
    `0198e331-e578-7000-a000-${String(n).padStart(12, "0")}`,
  );

const PROJECTION_REVISION_TERM = /projection_revision:"(?<revision>[^"]+)"/gu;
const revisionsIn = (query: string): string[] =>
  [...query.matchAll(PROJECTION_REVISION_TERM)].flatMap(({ groups }) => {
    const named = groups?.["revision"];
    return named === undefined ? [] : [named];
  });

/**
 * The engine of one index: documents by revision, and deletes it accepted but
 * applies only once their split matures, as Quickwit does.
 */
const held = new Map<string, number>();
/** Every delete query the engine accepted, verbatim. */
const acceptedDeletes: string[] = [];
let splitsMature = false;
let nextOpstamp = 1;
/** What the engine's shard positions say: by default, all published. */
let shardPositions = caughtUpShardPositions;

const matureSplits = () => {
  splitsMature = true;
  for (const query of acceptedDeletes) {
    // Only an exact revision disjunction is applied; anything wider is a
    // defect the assertions on `acceptedDeletes` name.
    const revisions = revisionsIn(query);
    if (
      query !==
      revisions.map((id) => `projection_revision:"${id}"`).join(" OR ")
    ) {
      panic(`The engine was asked an unexpected delete: ${query}`);
    }
    for (const deleted of revisions) {
      held.delete(deleted);
    }
  }
};

const laggingSplit = (requiredOpstamp: number): CorpusIndexSettlementSplit => ({
  splitId: "split-immature",
  state: "Published",
  appliedOpstamp: requiredOpstamp - 1,
  publishedAt: DELETE_TASK_CREATED_AT,
  maturity: { type: "immature", maturesAt: FAR_FUTURE },
});

const engine = {
  readIngestShardPositions: async (
    input: Parameters<typeof caughtUpShardPositions>[0],
  ) => await shardPositions(input),
  aggregate: async ({ query }: { query: string }) =>
    Result.ok({
      projection_revisions: {
        buckets: revisionsIn(query).flatMap((key) => {
          const count = held.get(key) ?? 0;
          return count === 0 ? [] : [{ key, doc_count: count }];
        }),
        doc_count_error_upper_bound: 0,
        sum_other_doc_count: 0,
      },
    }),
  deleteByQuery: async ({ query }: { query: string }) => {
    acceptedDeletes.push(query);
    const opstamp = nextOpstamp;
    nextOpstamp += 1;
    return Result.ok({ opstamp, createdAt: DELETE_TASK_CREATED_AT });
  },
  search: async ({ query }: { query: string }) =>
    Result.ok({
      numHits: revisionsIn(query).reduce(
        (total, key) => total + (held.get(key) ?? 0),
        0,
      ),
      hits: [],
      snippets: [],
    }),
  readDeleteSettlements: async ({
    tasks,
  }: {
    tasks: readonly { requiredOpstamp: number }[];
  }) =>
    Result.ok(
      tasks.map(({ requiredOpstamp }) => {
        const lagging = splitsMature ? [] : [laggingSplit(requiredOpstamp)];
        return Result.ok({
          requiredOpstamp,
          provingSplits: 1,
          excludedSplits: 0,
          laggingSplits: lagging.length,
          minAppliedOpstamp: splitsMature
            ? requiredOpstamp
            : requiredOpstamp - 1,
          settled: splitsMature,
          laggingProvingSplits: lagging,
          laggingExcludedSplits: [],
        } satisfies CorpusIndexDeleteSettlement);
      }),
    ),
};

/** The database clock every lease, barrier and queue instant is read from. */
const databaseNow = async (): Promise<Date> => {
  const { rows } = await db.execute<{ now: Date | string }>(
    sql`SELECT clock_timestamp() AS now`,
  );
  return new Date(rows.at(0)?.now ?? panic("The database clock is missing"));
};

/** When the first attempt of each test ran, on the database clock. */
let attemptedAt: Date;

beforeEach(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  attemptedAt = new Date((await databaseNow()).getTime() - ATTEMPT_AGE_MS);
  for (const ddl of await corpusProjectionMigrationDdl()) {
    // db-await-in-loop: DDL applies in migration order
    await db.execute(sql.raw(ddl));
  }
  fixture.reset();
  held.clear();
  acceptedDeletes.length = 0;
  splitsMature = false;
  nextOpstamp = 1;
  shardPositions = caughtUpShardPositions;
  await fixture.readyPair();
});

afterEach(async () => {
  await client.close();
});

const subject = (n: number) =>
  ({
    type: "subjects",
    entityIds: [toSafeId<"caseLawDecision">(entityId(n))],
  }) as const;

/** A desired upsert the generation has not appended yet. */
const desire = async (generation: Generation, n: number) =>
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation,
    entityId: entityId(n),
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: fingerprint(1),
    desiredIndexId: routeOf(generation),
    // Queued before the first attempt, which runs on an earlier clock.
    updatedAt: QUEUED_AT,
  });

const reserve = async (
  generation: Generation,
  n: number,
  id: ProjectionIntentId,
  testNow?: Date,
): Promise<CorpusProjectionIntentLease[]> =>
  await runInTransaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(tx, {
        family: "case_law",
        generation,
        scope: subject(n),
        limit: 8,
        leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
        ...(testNow === undefined ? {} : { testNow }),
        newIntentId: () => id,
      }),
  );

const start = async (lease: CorpusProjectionIntentLease, testNow?: Date) =>
  await runInTransaction(
    async (tx) =>
      await startCorpusProjectionAppendTx(tx, {
        intentId: lease.intentId,
        leaseToken: lease.leaseToken,
        ...(testNow === undefined ? {} : { testNow }),
      }),
  );

/** A first attempt whose response was lost: its revision goes to cleanup. */
const loseAppend = async (
  generation: Generation,
  n: number,
  id: ProjectionIntentId,
  /** Minutes after the first attempt this one runs, past its backoff. */
  laterByMinutes = 0,
) => {
  const at = new Date(attemptedAt.getTime() + laterByMinutes * 60_000);
  const [lease] = await reserve(generation, n, id, at);
  if (lease === undefined) {
    panic("Expected the attempt to be reserved");
  }
  expect(await start(lease, at)).toBe("started");
  expect(
    await runInTransaction(
      async (tx) =>
        await abandonCorpusProjectionAppendTx(tx, {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
          testNow: at,
          errorMessage: "append response was lost",
          exit: { type: "unknown", rejection: "unknown", fault: "document" },
        }),
    ),
  ).toEqual({ status: "cleanup_pending" });
  // The lost request may have written its documents after all.
  held.set(id, 2);
};

/**
 * Claim the revision's cleanup, issue its exact delete and record it: the
 * revision is `cleanup_committed`, its delete waiting on an immature split.
 */
const issueDelete = async (
  generation: Generation,
  n: number,
  id: ProjectionIntentId,
) => {
  const claimed = await runInTransaction(
    async (tx) =>
      await claimCorpusProjectionCleanupTx(tx, {
        family: "case_law",
        generation,
        scope: subject(n),
        indexId: routeOf(generation),
        limit: 8,
        leaseMs: 60_000,
      }),
  );
  const lease =
    claimed.leases.find(({ intentId }) => intentId === id) ??
    panic(`Expected the cleanup of ${id} to be claimed`);
  const task = await deleteCorpusProjectionRevisions({
    client: engine,
    request: coalescedCorpusProjectionDeleteBatch(routeOf(generation), [id]),
  });
  if (task.isErr()) {
    panic("The fake engine refused a delete");
  }
  await runInTransaction(
    async (tx) =>
      await recordCorpusProjectionDeleteTx(tx, {
        intentIds: [id],
        indexId: routeOf(generation),
        leaseToken: lease.leaseToken,
        deleteOpstamp: task.value.opstamp,
        deleteTaskCreatedAt: task.value.createdAt,
      }),
  );
};

/** One settlement turn: settle what the engine proves, release the rest. */
const settlementTurn = async (generation: Generation) => {
  const leases = await runInTransaction(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(tx, {
        family: "case_law",
        generation,
        indexId: routeOf(generation),
        limit: 8,
        taskLimit: 8,
        leaseMs: 60_000,
      }),
  );
  const verdicts = await CorpusProjectionCleanupSettlementProof.verifyAll({
    client: engine,
    indexId: routeOf(generation),
    leases,
  });
  const reasons: string[] = [];
  for (const { lease, result } of verdicts) {
    if (result.isErr()) {
      return panic("Settlement verification failed");
    }
    const verdict = result.value;
    if (verdict.status === "verified") {
      // db-await-in-loop: one settlement per verified lease
      await runInTransaction(
        async (tx) =>
          await settleCorpusProjectionCleanupTx(tx, { proof: verdict.proof }),
      );
      reasons.push("settled");
    } else {
      // db-await-in-loop: one release per pending lease
      await runInTransaction(
        async (tx) =>
          await releaseCorpusProjectionCleanupSettlementTx(tx, { lease }),
      );
      reasons.push(verdict.reason);
    }
  }
  return reasons;
};

/** A committed revision's publish barrier, as its acceptance stored it. */
const storedBarrierOf = async (id: ProjectionIntentId): Promise<Date> =>
  (
    await db
      .select({ barrier: corpusIndexProjectionIntents.appendPublishBarrierAt })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.id, id))
  ).at(0)?.barrier ?? panic(`No publish barrier for ${id}`);

/**
 * Start and accept the reserved revision, then prove it exactly at its
 * publish barrier, the first instant the proof may apply it.
 */
const appendAndApply = async (lease: CorpusProjectionIntentLease) => {
  expect(await start(lease)).toBe("started");
  held.set(lease.intentId, 1);
  const recorded = await runInTransaction(
    async (tx) =>
      await recordAcceptedCorpusProjectionAppendsTx(tx, {
        accepted: [
          {
            intentId: lease.intentId,
            leaseToken: lease.leaseToken,
            documentCount: 1,
          },
        ],
        delivery: { type: "ingest_api" },
      }),
  );
  expect(recorded.at(0)?.status).toBe("accepted");
  const census = await proveCorpusProjectionRevisionsPresent({
    client: engine,
    indexId: lease.indexId,
    expected: [{ revision: lease.intentId, documentCount: 1 }],
  });
  if (census.isErr()) {
    panic("The fake engine refused a census");
  }
  const barrier = await storedBarrierOf(lease.intentId);
  const proved = await runInTransaction(
    async (tx) =>
      await proveAcceptedCorpusProjectionAppendsTx(tx, {
        indexId: lease.indexId,
        census: census.value,
        timing: await proofTimingAt(tx, { testNow: barrier }),
        testNow: barrier,
      }),
  );
  expect(proved.at(0)?.status).toBe("applied");
};

const stateOf = async (generation: Generation, n: number) =>
  (
    await db
      .select()
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.generation, generation),
          eq(corpusIndexProjectionStates.entityId, entityId(n)),
        ),
      )
  ).at(0) ?? panic(`No ${generation} state for decision ${n}`);

const statusOf = async (id: ProjectionIntentId) =>
  (
    await db
      .select({ status: corpusIndexProjectionIntents.status })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.id, id))
  ).at(0)?.status ?? panic(`No revision ${id}`);

const appliedFields = ({
  appliedAction,
  appliedEpoch,
  appliedRevision,
  appliedFingerprint,
  appliedIndexId,
  appliedAt,
  appliedRevisionSettled,
}: Awaited<ReturnType<typeof stateOf>>) => ({
  appliedAction,
  appliedEpoch,
  appliedRevision,
  appliedFingerprint,
  appliedIndexId,
  appliedAt,
  appliedRevisionSettled,
});

const readParity = async (pageSize = 8) => {
  const parity = await readCorpusIndexFlipParity({
    runInTransaction,
    family: "case_law",
    candidate: V10,
    exemptMinutes: 0,
    coverage: { pageSize, pageBudget: 100, resumeFrom: null },
  });
  return Result.isOk(parity)
    ? parity.value.verdict
    : panic(`Flip parity read failed: ${parity.error.message}`, parity.error);
};

const routeProofRows = async (generation: Generation) =>
  await db
    .select({
      indexId: corpusIndexRouteProofs.indexId,
      passNumber: corpusIndexRouteProofs.passNumber,
      provenPassNumber: corpusIndexRouteProofs.provenPassNumber,
      revokedAt: corpusIndexRouteProofs.revokedAt,
    })
    .from(corpusIndexRouteProofs)
    .where(eq(corpusIndexRouteProofs.generation, generation))
    .orderBy(corpusIndexRouteProofs.indexId);

const routeProofsRead = async (generation: Generation) =>
  (
    await runInTransaction(
      async (tx) =>
        await readCorpusIndexRouteProofsTx(tx, {
          family: "case_law",
          generation,
        }),
    )
  ).type;

test("a stored-revision generation appends beside an old revision whose delete waits on an immature split", async () => {
  await fixture.seedShown(V7, 4);
  await desire(V10, 4);
  const old = revision(1);
  await loseAppend(V10, 4, old);
  await issueDelete(V10, 4, old);
  expect(await settlementTurn(V10)).toEqual(["immature_split"]);
  expect(await statusOf(old)).toBe("cleanup_committed");
  const proofsBefore = await routeProofRows(V10);
  expect(await routeProofsRead(V10)).toBe("all_current");
  // The candidate does not show a decision the serving generation shows.
  expect((await readParity()).type).toBe("regressions");

  const fresh = revision(2);
  const [lease] = await reserve(V10, 4, fresh);
  if (lease === undefined) {
    panic("Expected the retry to be reserved beside the delete");
  }
  // The same desired epoch, as a new revision.
  expect(lease.epoch).toBe(1n);
  await appendAndApply(lease);
  const served = await stateOf(V10, 4);
  expect(served.appliedRevision).toBe(fresh);
  expect(await statusOf(old)).toBe("cleanup_committed");
  // Readers are given the new copy, so the candidate shows the decision.
  expect(await readParity()).toEqual({ type: "no_regression" });
  // Nothing about the overlap revoked or replaced a route proof.
  expect(await routeProofRows(V10)).toEqual(proofsBefore);
  expect(await routeProofsRead(V10)).toBe("all_current");

  // The old delete settles later and takes only its own revision.
  // Exactly the old revision's term: no other field, no other revision.
  expect(acceptedDeletes).toEqual([`projection_revision:"${old}"`]);
  matureSplits();
  expect(held.has(old)).toBe(false);
  expect(held.get(fresh)).toBe(1);
  expect(await settlementTurn(V10)).toEqual(["settled"]);
  expect(await statusOf(old)).toBe("settled");
  expect(await statusOf(fresh)).toBe("applied");
  const after = await stateOf(V10, 4);
  expect(appliedFields(after)).toEqual(appliedFields(served));
  expect(after.appliedRevisionSettled).toBe(false);
  expect(await readParity()).toEqual({ type: "no_regression" });
  expect(await routeProofRows(V10)).toEqual(proofsBefore);
  // Converged: nothing more to reserve.
  expect(await reserve(V10, 4, revision(3))).toEqual([]);
});

test("a query-only generation waits for the old revision's delete to settle", async () => {
  // Decision 5's canonical row and a v10 copy, so the v7 state has a row.
  await fixture.seedShown(V10, 5);
  await desire(V7, 5);
  const old = revision(11);
  await loseAppend(V7, 5, old);
  await issueDelete(V7, 5, old);
  expect(await settlementTurn(V7)).toEqual(["immature_split"]);

  // Hits there cannot tell the copies apart: however late, it waits.
  const farFuture = new Date(FAR_FUTURE.epochMilliseconds);
  expect(await reserve(V7, 5, revision(12), farFuture)).toEqual([]);
  expect(await reserve(V7, 5, revision(12))).toEqual([]);

  matureSplits();
  expect(await settlementTurn(V7)).toEqual(["settled"]);
  const [lease] = await reserve(V7, 5, revision(12));
  expect(lease?.intentId).toBe(revision(12));
});

test("a drift-retired copy is appended anew at once only where hits carry their revision", async () => {
  // Decision 1 is shown by both generations; a census finds both copies
  // drifted.
  const repairedAt = await databaseNow();
  for (const generation of [V10, V7] as const) {
    const drifted =
      (await stateOf(generation, 1)).appliedRevision ??
      panic("Expected decision 1 to be shown");
    // db-await-in-loop: one repair per generation
    await runInTransaction(
      async (tx) =>
        await repairAppliedCorpusProjectionDriftTx(tx, {
          family: "case_law",
          generation,
          indexId: routeOf(generation),
          revisions: [drifted],
        }),
    );
    // db-await-in-loop: the retired revision's status, per generation
    expect(await statusOf(drifted)).toBe("cleanup_pending");
  }

  const stored = await stateOf(V10, 1);
  expect(stored.appliedRevision).toBeNull();
  // Runnable now, not at the retired revision's settlement bound.
  expect(stored.updatedAt.getTime()).toBeLessThanOrEqual(
    (await databaseNow()).getTime(),
  );
  const [lease] = await reserve(V10, 1, revision(21));
  expect(lease?.intentId).toBe(revision(21));

  const queryOnly = await stateOf(V7, 1);
  expect(queryOnly.appliedRevision).toBeNull();
  // Queued for when its retired revision can have settled.
  expect(queryOnly.updatedAt.getTime()).toBeGreaterThan(
    repairedAt.getTime() + 60 * 60_000,
  );
  expect(await reserve(V7, 1, revision(22))).toEqual([]);
});

test("an erasure during the overlap fences the new revision and waits for both", async () => {
  await fixture.seedShown(V7, 6);
  await desire(V10, 6);
  const old = revision(31);
  await loseAppend(V10, 6, old);
  await issueDelete(V10, 6, old);
  const [lease] = await reserve(V10, 6, revision(32));
  if (lease === undefined) {
    panic("Expected the retry to be reserved beside the delete");
  }
  await appendAndApply(lease);

  // The decision is erased canonically, at a newer projection epoch.
  await runInTransaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${CORPUS_PROJECTION_SEEDING_GUARD_OFF_SETTING}, 'off', true)`,
    );
    await tx
      .update(caseLawDecisions)
      .set({ projectionEpoch: 2n })
      .where(eq(caseLawDecisions.id, toSafeId<"caseLawDecision">(entityId(6))));
    await tx
      .update(corpusIndexProjectionStates)
      .set({
        desiredAction: "erase",
        desiredEpoch: 2n,
        desiredFingerprint: null,
        desiredIndexId: null,
      })
      .where(
        and(
          eq(corpusIndexProjectionStates.generation, V10),
          eq(corpusIndexProjectionStates.entityId, entityId(6)),
        ),
      );
  });
  const erase = async () =>
    await runInTransaction(
      async (tx) =>
        await advanceCorpusProjectionErasuresTx(tx, {
          family: "case_law",
          generation: V10,
          scope: subject(6),
          limit: 8,
        }),
    );

  const first = await erase();
  expect(first.scheduledRevisions).toEqual([revision(32)]);
  expect(first.appliedEntityIds).toEqual([]);
  const fenced = await stateOf(V10, 6);
  expect(fenced.appliedRevision).toBeNull();
  expect(fenced.appliedAction).toBeNull();
  // An erasure is never appended.
  expect(await reserve(V10, 6, revision(33))).toEqual([]);

  // The old revision settling is not enough: the new one is still owed a
  // delete.
  matureSplits();
  expect(await settlementTurn(V10)).toEqual(["settled"]);
  expect(await statusOf(old)).toBe("settled");
  expect(await statusOf(revision(32))).toBe("cleanup_pending");
  expect((await erase()).appliedEntityIds).toEqual([]);
  expect((await stateOf(V10, 6)).appliedAction).toBeNull();
});

/** The oracle's stored-revision hold, from the contract's counts alone. */
const expectedHold = ({
  holding,
  uncommitted,
  olderCopies,
}: {
  holding: number;
  uncommitted: number;
  olderCopies: number;
}): CorpusIndexAppendHold => {
  if (holding > 0) {
    return "held_by_revision";
  }
  if (uncommitted > CORPUS_INDEX_APPEND_MAX_DELETING_REVISIONS) {
    return "held_by_deleting_revisions";
  }
  if (olderCopies + 1 > CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES) {
    return "held_by_unsettled_deletes";
  }
  return "clear";
};

test("the reservation gate holds back exactly what the contract says, for any mix of other revisions and the copy the state names", async () => {
  const NAMED = revision(900);
  const probeGate = async (
    others: readonly { status: CorpusIndexIntentStatus; named: boolean }[],
    retrieval: CorpusRevisionRetrieval,
  ): Promise<{ held: boolean; hold: CorpusIndexAppendHold }> => {
    const values =
      others.length === 0
        ? sql`SELECT NULL::text AS status, NULL::uuid AS id WHERE false`
        : sql`VALUES ${sql.join(
            others.map(
              ({ status, named }, index) =>
                sql`(${status}::text, ${named ? NAMED : revision(901 + index)}::uuid)`,
            ),
            sql`, `,
          )}`;
    const gate = {
      retrieval,
      namedRevision: sql`${NAMED}::uuid`,
      others: (condition) => sql`
          SELECT 1 FROM (${values}) AS other (status, id)
          WHERE ${condition({ status: sql`other.status`, id: sql`other.id` })}`,
    } satisfies CorpusProjectionAppendGateOptions;
    const { rows } = await db.execute<{
      clear: boolean;
      hold: CorpusIndexAppendHold;
    }>(
      sql`SELECT ${corpusIndexProjectionAppendGateIsClear(gate)} AS clear,
        ${corpusIndexProjectionAppendHold(gate)} AS hold`,
    );
    const row = rows.at(0) ?? panic("The gate probe returned no row");
    return { held: !row.clear, hold: row.hold };
  };
  const stored: CorpusRevisionRetrieval = {
    type: "stored",
    field: "projection_revision",
  };
  const queryOnly: CorpusRevisionRetrieval = {
    type: "query_only",
    field: "projection_revision",
  };
  await assertProperty(
    "the reservation gate holds back exactly what the contract says, for any mix of other revisions and the copy the state names",
    fc.asyncProperty(
      fc.array(fc.constantFrom(...CORPUS_INDEX_INTENT_STATUSES), {
        maxLength: 7,
      }),
      fc.option(fc.constantFrom(...CORPUS_INDEX_INTENT_STATUSES), {
        nil: null,
      }),
      async (statuses, namedStatus) => {
        const others = [
          ...statuses.map((status) => ({ status, named: false })),
          ...(namedStatus === null
            ? []
            : [{ status: namedStatus, named: true }]),
        ];
        const servesNamedCopy = (other: (typeof others)[number]) =>
          other.named && other.status === "applied";
        // The copy readers are given is appended beside, and counts as the
        // revision its replacement's proof will send to cleanup.
        const holding = others.filter(
          (other) =>
            CORPUS_INDEX_INTENT_APPEND_GATE[other.status] === "holds" &&
            !servesNamedCopy(other),
        );
        // Older copies the engine may still hold whole: no delete of them is
        // committed yet.
        const uncommitted = others.filter(
          (other) =>
            CORPUS_INDEX_INTENT_APPEND_GATE[other.status] === "deleting" ||
            servesNamedCopy(other),
        );
        // Every older copy, those under a committed delete included.
        const olderCopies = [
          ...uncommitted,
          ...others.filter(
            (other) =>
              CORPUS_INDEX_INTENT_APPEND_GATE[other.status] ===
              "delete_committed",
          ),
        ];
        const expectedStoredHold = expectedHold({
          holding: holding.length,
          uncommitted: uncommitted.length,
          olderCopies: olderCopies.length,
        });
        expect(await probeGate(others, stored)).toEqual({
          held: expectedStoredHold !== "clear",
          hold: expectedStoredHold,
        });
        // The rule before committed deletes were told apart: every copy being
        // deleted, committed or not, counted against one. Anything it let
        // through still passes, so a release of either rule running beside
        // the other never takes an entity the other would refuse for a
        // revision in flight.
        const legacyHeld =
          holding.length > 0 ||
          others.filter(
            (other) =>
              CORPUS_INDEX_INTENT_APPEND_GATE[other.status] !== "holds" &&
              CORPUS_INDEX_INTENT_APPEND_GATE[other.status] !== "quiescent",
          ).length +
            others.filter(servesNamedCopy).length >
            1;
        if (!legacyHeld) {
          expect(expectedStoredHold).toBe("clear");
        }
        // A generation that cannot tell copies apart waits for every one,
        // the named copy included.
        const queryOnlyHeld = others.some(
          ({ status }) =>
            CORPUS_INDEX_INTENT_APPEND_GATE[status] !== "quiescent",
        );
        expect(await probeGate(others, queryOnly)).toEqual({
          held: queryOnlyHeld,
          hold: queryOnlyHeld ? "held_by_revision" : "clear",
        });
      },
    ),
    { numRuns: 300 },
  );
});

test("one append per entity and epoch: a second reservation beside the delete finds nothing", async () => {
  await fixture.seedShown(V7, 7);
  await desire(V10, 7);
  const old = revision(41);
  await loseAppend(V10, 7, old);
  await issueDelete(V10, 7, old);
  const [lease] = await reserve(V10, 7, revision(42));
  expect(lease?.intentId).toBe(revision(42));
  // The reserved retry holds the entity; neither a second walk nor a second
  // row at the same epoch can join it.
  expect(await reserve(V10, 7, revision(43))).toEqual([]);
  expect(
    await db
      .select({ id: corpusIndexProjectionIntents.id })
      .from(corpusIndexProjectionIntents)
      .where(
        and(
          eq(corpusIndexProjectionIntents.generation, V10),
          eq(corpusIndexProjectionIntents.entityId, entityId(7)),
        ),
      )
      .orderBy(corpusIndexProjectionIntents.id),
  ).toEqual([{ id: old }, { id: revision(42) }]);
});

test("a second revision being deleted holds the append back until one of them settles", async () => {
  await fixture.seedShown(V7, 8);
  await desire(V10, 8);
  // Two lost attempts: the second runs beside the first one's delete.
  await loseAppend(V10, 8, revision(51));
  await loseAppend(V10, 8, revision(52), 5);
  expect(await statusOf(revision(51))).toBe("cleanup_pending");
  expect(await statusOf(revision(52))).toBe("cleanup_pending");
  // Two older copies may be searchable; a third attempt waits.
  expect(await reserve(V10, 8, revision(53))).toEqual([]);

  await issueDelete(V10, 8, revision(51));
  matureSplits();
  expect(await settlementTurn(V10)).toEqual(["settled"]);
  expect(await statusOf(revision(51))).toBe("settled");
  // One left being deleted: the append runs beside it.
  const [lease] = await reserve(V10, 8, revision(53));
  expect(lease?.intentId).toBe(revision(53));
});

const STORED: CorpusRevisionRetrieval = {
  type: "stored",
  field: "projection_revision",
};

/** The hold the append gate puts on the entity of a stored-revision generation. */
const holdOf = async (generation: Generation, n: number) => {
  const { rows } = await db.execute<{ hold: CorpusIndexAppendHold }>(
    sql`SELECT ${corpusProjectionAppendHold(STORED)} AS hold
      FROM ${corpusIndexProjectionStates}
      WHERE ${corpusIndexProjectionStates.generation} = ${generation}
        AND ${corpusIndexProjectionStates.entityId} = ${entityId(n)}`,
  );
  return rows.at(0)?.hold ?? panic(`No ${generation} state for decision ${n}`);
};

test("two lost revisions whose deletes the engine committed no longer hold the append, and settling them leaves the new copy whole", async () => {
  await fixture.seedShown(V7, 14);
  await desire(V10, 14);
  // The second attempt runs beside the first one's committed delete, and is
  // lost too: both deletes then wait on an immature split.
  await loseAppend(V10, 14, revision(81));
  await issueDelete(V10, 14, revision(81));
  await loseAppend(V10, 14, revision(82), 5);
  await issueDelete(V10, 14, revision(82));
  expect(await settlementTurn(V10)).toEqual([
    "immature_split",
    "immature_split",
  ]);
  expect(await statusOf(revision(81))).toBe("cleanup_committed");
  expect(await statusOf(revision(82))).toBe("cleanup_committed");
  expect(await holdOf(V10, 14)).toBe("clear");
  expect((await readParity()).type).toBe("regressions");

  const [lease] = await reserve(V10, 14, revision(83));
  if (lease === undefined) {
    panic("Expected the third attempt to be reserved beside both deletes");
  }
  // The reserved attempt holds the entity under either rule: no second
  // reservation joins it.
  expect(await holdOf(V10, 14)).toBe("held_by_revision");
  expect(await reserve(V10, 14, revision(84))).toEqual([]);
  await appendAndApply(lease);
  expect((await stateOf(V10, 14)).appliedRevision).toBe(revision(83));
  // Readers are given the new copy alone while both old ones linger.
  expect(await readersSee(V10, 14)).toEqual([revision(83)]);
  expect(held.get(revision(81))).toBe(2);
  expect(held.get(revision(82))).toBe(2);
  expect(await readParity()).toEqual({ type: "no_regression" });
  const served = await stateOf(V10, 14);

  // Each delete names its own revision and nothing else.
  expect(acceptedDeletes).toEqual([
    `projection_revision:"${revision(81)}"`,
    `projection_revision:"${revision(82)}"`,
  ]);
  matureSplits();
  expect(held.has(revision(81))).toBe(false);
  expect(held.has(revision(82))).toBe(false);
  expect(held.get(revision(83))).toBe(1);
  expect(await settlementTurn(V10)).toEqual(["settled", "settled"]);
  expect(await statusOf(revision(83))).toBe("applied");
  expect(appliedFields(await stateOf(V10, 14))).toEqual(appliedFields(served));
  expect(await readParity()).toEqual({ type: "no_regression" });
});

test("a delete not yet committed still counts against one: two of them hold the append until one is committed", async () => {
  await fixture.seedShown(V7, 15);
  await desire(V10, 15);
  await loseAppend(V10, 15, revision(91));
  await loseAppend(V10, 15, revision(92), 5);
  expect(await holdOf(V10, 15)).toBe("held_by_deleting_revisions");
  expect(await reserve(V10, 15, revision(93))).toEqual([]);

  // Committing one delete leaves a single older copy the engine may still
  // hold whole.
  await issueDelete(V10, 15, revision(91));
  expect(await statusOf(revision(91))).toBe("cleanup_committed");
  // The same claim took the other one; its delete is not committed yet.
  expect(await statusOf(revision(92))).toBe("cleanup_started");
  expect(await holdOf(V10, 15)).toBe("clear");
  const [lease] = await reserve(V10, 15, revision(93));
  expect(lease?.intentId).toBe(revision(93));
});

test("a served copy with a lost replacement under a committed delete takes the next replacement beside both", async () => {
  const old = await standServed(V10, 16);
  await desireEpoch(V10, 16, 2);
  await loseAppend(V10, 16, revision(95));
  // The served copy plus a delete not yet committed fill the budget.
  expect(await holdOf(V10, 16)).toBe("held_by_deleting_revisions");
  await issueDelete(V10, 16, revision(95));
  expect(await holdOf(V10, 16)).toBe("clear");
  const [lease] = await reserve(V10, 16, revision(96));
  if (lease === undefined) {
    panic("Expected the replacement to be reserved");
  }
  expect(await readersSee(V10, 16)).toEqual([old]);
  await appendAndApply(lease);
  expect(await readersSee(V10, 16)).toEqual([revision(96)]);
  expect(await statusOf(old)).toBe("cleanup_pending");
  expect(await statusOf(revision(95))).toBe("cleanup_committed");
});

test("an entity whose older copies reach the copy cap waits, named as held by unsettled deletes, until one settles", async () => {
  await fixture.seedShown(V7, 17);
  await desire(V10, 17);
  for (
    let attempt = 0;
    attempt < CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES;
    attempt += 1
  ) {
    // db-await-in-loop: each attempt runs beside the deletes before it
    await loseAppend(V10, 17, revision(100 + attempt), 5 * attempt);
    // db-await-in-loop: each attempt's delete is committed before the next
    await issueDelete(V10, 17, revision(100 + attempt));
  }
  expect(await holdOf(V10, 17)).toBe("held_by_unsettled_deletes");
  expect(await reserve(V10, 17, revision(110))).toEqual([]);
  // The gauge names the hold on the entity's route, aged from its oldest
  // committed delete.
  const gauge = (
    await db.execute<{
      index_id: string;
      count: number | null;
      age: number | null;
    }>(caseLawUnsettledDeleteHoldsQuery(V10))
  ).rows;
  expect(gauge.map(({ index_id, count }) => ({ index_id, count }))).toEqual([
    { index_id: routeOf(V10), count: 1 },
  ]);
  expect(gauge.at(0)?.age).toBeGreaterThan(0);
  // The freshness task's read: every active stored-revision generation in
  // one statement, the v10 route held and nothing else.
  const holds = await runInTransaction(
    async (tx) => await readCaseLawUnsettledDeleteHoldsTx(tx),
  );
  const heldRoutes = Result.isError(holds)
    ? panic("The unsettled-delete holds read failed", holds.error)
    : holds.value;
  expect(
    heldRoutes.map(({ generation, indexId, held: measurement }) => ({
      generation,
      indexId,
      held: measurement,
    })),
  ).toEqual([
    {
      generation: V10,
      indexId: routeOf(V10),
      held: { type: "measured", count: 1 },
    },
  ]);
  // The parity sample says why the decision is not shown.
  const sampled = await readCorpusIndexFlipParity({
    runInTransaction,
    family: "case_law",
    candidate: V10,
    exemptMinutes: 0,
    coverage: { pageSize: 8, pageBudget: 100, resumeFrom: null },
  });
  const { regressions } = Result.isError(sampled)
    ? panic("Flip parity read failed", sampled.error)
    : sampled.value;
  expect(
    regressions.sample
      .filter(({ entityId: id }) => id === entityId(17))
      .map(({ appendHold, unsettledDeletes }) => ({
        appendHold,
        unsettledDeletes,
      })),
  ).toEqual([
    {
      appendHold: "held_by_unsettled_deletes",
      unsettledDeletes: CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES,
    },
  ]);

  matureSplits();
  expect(await settlementTurn(V10)).toEqual(
    Array.from(
      { length: CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES },
      () => "settled",
    ),
  );
  expect(await holdOf(V10, 17)).toBe("clear");
  const [lease] = await reserve(V10, 17, revision(110));
  expect(lease?.intentId).toBe(revision(110));
});

/**
 * The read grace of a replaced copy has run out: its fence moved into the
 * past, as the claim reads it on the database clock.
 */
const elapseReadGrace = async (id: ProjectionIntentId) => {
  await db
    .update(corpusIndexProjectionIntents)
    .set({ cleanupNotBefore: sql`clock_timestamp() - interval '1 second'` })
    .where(eq(corpusIndexProjectionIntents.id, id));
};

/** A newer desired upsert of an entity the generation already serves. */
const desireEpoch = async (
  generation: Generation,
  n: number,
  epoch: number,
) => {
  await db
    .update(caseLawDecisions)
    .set({ projectionEpoch: BigInt(epoch) })
    .where(eq(caseLawDecisions.id, toSafeId<"caseLawDecision">(entityId(n))));
  await db
    .update(corpusIndexProjectionStates)
    .set({
      desiredEpoch: BigInt(epoch),
      desiredFingerprint: fingerprint(epoch),
      updatedAt: QUEUED_AT,
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.generation, generation),
        eq(corpusIndexProjectionStates.entityId, entityId(n)),
      ),
    );
};

/**
 * The copies of the entity a reader of a stored-revision generation is
 * given: the revision PostgreSQL names as applied, while the engine holds it.
 */
const readersSee = async (generation: Generation, n: number) => {
  const { appliedRevision } = await stateOf(generation, n);
  return appliedRevision !== null && held.has(appliedRevision)
    ? [appliedRevision]
    : [];
};

/**
 * A served entity of `generation`, its copy held by the engine. Every active
 * generation has the decision's desired state, as the seeding guard demands.
 */
const standServed = async (generation: Generation, n: number) => {
  await fixture.seedShown(generation === V7 ? V10 : V7, n);
  await fixture.seedShown(generation, n);
  const { appliedRevision } = await stateOf(generation, n);
  if (appliedRevision === null) {
    return panic("Expected the seeded entity to be served");
  }
  held.set(appliedRevision, 1);
  return appliedRevision;
};

test("a stored-revision replacement is appended beside the served copy, and its proof sends the old copy to cleanup in the same transaction", async () => {
  const old = await standServed(V10, 11);
  expect(await readersSee(V10, 11)).toEqual([old]);
  await desireEpoch(V10, 11, 2);

  // The named copy does not hold the replacement back. It is appended an
  // attempt's age ago, so the proof below runs on the database clock past
  // its publish barrier, as the read grace it schedules counts from that clock.
  const [lease] = await reserve(V10, 11, revision(61), attemptedAt);
  if (lease === undefined) {
    panic("Expected the replacement to be reserved beside the served copy");
  }
  expect(lease.epoch).toBe(2n);
  expect(await start(lease, attemptedAt)).toBe("started");
  held.set(lease.intentId, 1);
  const recorded = await runInTransaction(
    async (tx) =>
      await recordAcceptedCorpusProjectionAppendsTx(tx, {
        accepted: [
          {
            intentId: lease.intentId,
            leaseToken: lease.leaseToken,
            documentCount: 1,
          },
        ],
        delivery: { type: "ingest_api" },
        testNow: attemptedAt,
      }),
  );
  expect(recorded.at(0)?.status).toBe("accepted");
  // Both copies are in the engine; readers are still given the old one.
  expect(await readersSee(V10, 11)).toEqual([old]);
  expect(await statusOf(old)).toBe("applied");

  const census = await proveCorpusProjectionRevisionsPresent({
    client: engine,
    indexId: lease.indexId,
    expected: [{ revision: lease.intentId, documentCount: 1 }],
  });
  if (census.isErr()) {
    panic("The fake engine refused a census");
  }
  expect((await storedBarrierOf(lease.intentId)).getTime()).toBeLessThan(
    (await databaseNow()).getTime(),
  );
  const proved = await runInTransaction(
    async (tx) =>
      await proveAcceptedCorpusProjectionAppendsTx(tx, {
        indexId: lease.indexId,
        census: census.value,
        timing: await proofTimingAt(tx),
      }),
  );
  expect(proved.at(0)?.status).toBe("applied");
  // One transaction named the replacement and retired the old copy.
  expect(await readersSee(V10, 11)).toEqual([lease.intentId]);
  expect(await statusOf(old)).toBe("cleanup_pending");
  expect(await statusOf(lease.intentId)).toBe("applied");
  const replaced = (
    await db
      .select({ lastError: corpusIndexProjectionIntents.lastError })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.id, old))
  ).at(0);
  expect(replaced?.lastError).toBe(
    "projection revision replaced by a newer applied revision",
  );
  // A search that began before the proof may still read the old copy: its
  // delete waits out the read grace after the proof.
  const graced = (
    await db.execute<{ graced: boolean }>(sql`
      SELECT cleanup_not_before >= updated_at
        + make_interval(secs => ${CORPUS_PROJECTION_REPLACED_COPY_READ_GRACE_MS / 1000})
        AS graced
      FROM corpus_index_projection_intents
      WHERE id = ${old}::uuid`)
  ).rows.at(0)?.graced;
  expect(graced).toBe(true);
  const tooSoon = await runInTransaction(
    async (tx) =>
      await claimCorpusProjectionCleanupTx(tx, {
        family: "case_law",
        generation: V10,
        scope: subject(11),
        indexId: routeOf(V10),
        limit: 8,
        leaseMs: 60_000,
      }),
  );
  expect(tooSoon.leases.map(({ intentId }) => intentId)).not.toContain(old);

  // Past the grace, its delete names the old revision alone and leaves the
  // new copy served.
  await elapseReadGrace(old);
  await issueDelete(V10, 11, old);
  expect(acceptedDeletes).toEqual([`projection_revision:"${old}"`]);
  expect(await readersSee(V10, 11)).toEqual([lease.intentId]);
  matureSplits();
  expect(await settlementTurn(V10)).toEqual(["settled"]);
  expect(await statusOf(old)).toBe("settled");
  expect(held.has(old)).toBe(false);
  expect(await readersSee(V10, 11)).toEqual([lease.intentId]);
  expect((await stateOf(V10, 11)).appliedRevision).toBe(lease.intentId);
  // Converged: nothing more to reserve.
  expect(await reserve(V10, 11, revision(62))).toEqual([]);
});

test("a stored-revision replacement waits while the copy its predecessor replaced is still being deleted", async () => {
  await standServed(V10, 12);
  await desireEpoch(V10, 12, 2);
  const [second] = await reserve(V10, 12, revision(71));
  if (second === undefined) {
    panic("Expected the first replacement to be reserved");
  }
  await appendAndApply(second);
  const { appliedRevision: first } = await stateOf(V10, 12);
  expect(first).toBe(second.intentId);
  const retiring =
    (
      await db
        .select({ id: corpusIndexProjectionIntents.id })
        .from(corpusIndexProjectionIntents)
        .where(
          and(
            eq(corpusIndexProjectionIntents.generation, V10),
            eq(corpusIndexProjectionIntents.entityId, entityId(12)),
            eq(corpusIndexProjectionIntents.status, "cleanup_pending"),
          ),
        )
    ).at(0)?.id ?? panic("Expected the replaced copy in cleanup");

  // A third version arrives before the replaced copy's delete settles: the
  // served copy plus the one being deleted already use the budget.
  await desireEpoch(V10, 12, 3);
  expect(await reserve(V10, 12, revision(72))).toEqual([]);
  expect(await readersSee(V10, 12)).toEqual([second.intentId]);

  await elapseReadGrace(retiring);
  await issueDelete(V10, 12, retiring);
  matureSplits();
  expect(await settlementTurn(V10)).toEqual(["settled"]);
  const [third] = await reserve(V10, 12, revision(72));
  expect(third?.intentId).toBe(revision(72));
  expect(third?.epoch).toBe(3n);
});

/** One erasure turn of `generation`, over decision `n` alone. */
const erasureTurn = async (generation: Generation, n: number) =>
  await runInTransaction(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(tx, {
        family: "case_law",
        generation,
        scope: subject(n),
        limit: 8,
      }),
  );

test("a query_only replacement is appended only after the erasure turn retires the served copy and its delete settles", async () => {
  const old = await standServed(V7, 13);
  await desireEpoch(V7, 13, 2);
  // Readers of v7 cannot tell two copies apart: nothing is appended beside
  // the copy they are given.
  expect(await reserve(V7, 13, revision(81))).toEqual([]);
  expect(await statusOf(old)).toBe("applied");
  expect((await stateOf(V7, 13)).appliedRevision).toBe(old);

  // The erasure turn retires the copy: it leaves `applied` for cleanup and
  // the state stops naming it. Still nothing is appended beside it.
  expect((await erasureTurn(V7, 13)).retiredEntityIds).toEqual([entityId(13)]);
  expect(await statusOf(old)).toBe("cleanup_pending");
  expect((await stateOf(V7, 13)).appliedRevision).toBeNull();
  expect(await reserve(V7, 13, revision(81))).toEqual([]);
  // A second turn finds nothing left to retire.
  expect((await erasureTurn(V7, 13)).retiredEntityIds).toEqual([]);

  // Its delete names the old revision alone and waits on an immature split;
  // the replacement waits with it, so the index never holds two copies.
  await elapseReadGrace(old);
  await issueDelete(V7, 13, old);
  expect(acceptedDeletes).toEqual([`projection_revision:"${old}"`]);
  expect(await settlementTurn(V7)).toEqual(["immature_split"]);
  expect(await reserve(V7, 13, revision(81))).toEqual([]);
  expect(held.has(old)).toBe(true);

  matureSplits();
  expect(held.has(old)).toBe(false);
  expect(await settlementTurn(V7)).toEqual(["settled"]);
  // The settlement woke the state: the replacement is reserved at once.
  const [lease] = await reserve(V7, 13, revision(81));
  if (lease === undefined) {
    panic("Expected the replacement once the old copy settled");
  }
  expect(lease.epoch).toBe(2n);
  await appendAndApply(lease);
  expect((await stateOf(V7, 13)).appliedRevision).toBe(revision(81));
  expect([...held.keys()]).toEqual([revision(81)]);
  // Converged: nothing more to retire or reserve.
  expect((await erasureTurn(V7, 13)).retiredEntityIds).toEqual([]);
  expect(await reserve(V7, 13, revision(82))).toEqual([]);
});

test("the erasure turn leaves a stored-revision generation's served copy named", async () => {
  const old = await standServed(V10, 14);
  await desireEpoch(V10, 14, 2);
  expect((await erasureTurn(V10, 14)).retiredEntityIds).toEqual([]);
  expect(await statusOf(old)).toBe("applied");
  expect((await stateOf(V10, 14)).appliedRevision).toBe(old);
  // The replacement is appended beside it, as before.
  const [lease] = await reserve(V10, 14, revision(91));
  expect(lease?.epoch).toBe(2n);
});

test("the erasure turn keeps a blocked query_only state's copy named", async () => {
  const old = await standServed(V7, 15);
  await desireEpoch(V7, 15, 2);
  await db
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: "blocked",
      failureAttempts: 1,
      lastFailureKind: "canonical_invalid",
      lastFailureMessage: "quarantined",
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.generation, V7),
        eq(corpusIndexProjectionStates.entityId, entityId(15)),
      ),
    );
  // Nothing would deliver its replacement, so its copy stays.
  expect((await erasureTurn(V7, 15)).retiredEntityIds).toEqual([]);
  expect(await statusOf(old)).toBe("applied");
  expect((await stateOf(V7, 15)).appliedRevision).toBe(old);
});

test("states that name their applied copy at their own desired epoch never hold the stored walk's head", async () => {
  // As many repairs of a served revision as one reservation takes, queued
  // ahead of a takeable first append: none can be appended (their epoch's
  // append row is the named copy), so the walk must not offer them.
  const heads = [21, 22, 23, 24, 25, 26, 27, 28];
  for (const n of heads) {
    // db-await-in-loop: fixture rows, in order
    await standServed(V10, n);
  }
  await db
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: "repair_scheduled",
      updatedAt: new Date(QUEUED_AT.getTime() - 60 * 60_000),
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.generation, V10),
        inArray(corpusIndexProjectionStates.entityId, heads.map(entityId)),
      ),
    );
  await fixture.seedShown(V7, 29);
  await desire(V10, 29);
  const leases = await runInTransaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(tx, {
        family: "case_law",
        generation: V10,
        scope: {
          type: "subjects",
          entityIds: [...heads, 29].map((n) =>
            toSafeId<"caseLawDecision">(entityId(n)),
          ),
        },
        limit: heads.length,
        leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
        newIntentId: () => revision(91),
      }),
  );
  expect(leases.map(({ entityId: id }) => id)).toEqual([entityId(29)]);
  for (const n of heads) {
    // db-await-in-loop: one read per repaired state
    expect((await stateOf(V10, n)).workStatus).toBe("repair_scheduled");
  }
});

test("a proof whose batch also holds the served copy still retires it when it names the replacement", async () => {
  const old = await standServed(V10, 14);
  await desireEpoch(V10, 14, 2);
  const [lease] = await reserve(V10, 14, revision(95));
  if (lease === undefined) {
    panic("Expected the replacement to be reserved beside the served copy");
  }
  expect(await start(lease)).toBe("started");
  held.set(lease.intentId, 1);
  const recorded = await runInTransaction(
    async (tx) =>
      await recordAcceptedCorpusProjectionAppendsTx(tx, {
        accepted: [
          {
            intentId: lease.intentId,
            leaseToken: lease.leaseToken,
            documentCount: 1,
          },
        ],
        delivery: { type: "ingest_api" },
      }),
  );
  expect(recorded.at(0)?.status).toBe("accepted");
  // A census that read the served copy as committed before another proof
  // applied it, and the replacement beside it.
  const oldDocuments =
    (
      await db
        .select({
          count: corpusIndexProjectionIntents.expectedDocumentCount,
        })
        .from(corpusIndexProjectionIntents)
        .where(eq(corpusIndexProjectionIntents.id, old))
    ).at(0)?.count ?? panic("The served copy has no document count");
  held.set(old, oldDocuments);
  const census = await proveCorpusProjectionRevisionsPresent({
    client: engine,
    indexId: lease.indexId,
    expected: [
      { revision: old, documentCount: oldDocuments },
      { revision: lease.intentId, documentCount: 1 },
    ],
  });
  if (census.isErr()) {
    panic("The fake engine refused a census");
  }
  const barrier = await storedBarrierOf(lease.intentId);
  await runInTransaction(
    async (tx) =>
      await proveAcceptedCorpusProjectionAppendsTx(tx, {
        indexId: lease.indexId,
        census: census.value,
        timing: await proofTimingAt(tx, { testNow: barrier }),
        testNow: barrier,
      }),
  );
  expect(await statusOf(lease.intentId)).toBe("applied");
  expect(await readersSee(V10, 14)).toEqual([lease.intentId]);
  // The served copy was in the batch, and is still sent to cleanup.
  expect(await statusOf(old)).toBe("cleanup_pending");
});

/** The revision's row as the withdrawal and cleanup paths leave it. */
const intentOf = async (id: ProjectionIntentId) => {
  const [row] = await db
    .select({
      status: corpusIndexProjectionIntents.status,
      barrier: corpusIndexProjectionIntents.appendPublishBarrierAt,
      cleanupNotBefore: corpusIndexProjectionIntents.cleanupNotBefore,
    })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.id, id));
  return row ?? panic(`No row for ${id}`);
};

/**
 * An offline proof cycle of one subject at `testNow`. A log per call: the
 * readings are dated at `testNow`, ahead of the database clock.
 */
const proveAt = async (n: number, testNow: Date) =>
  await executeCorpusProjectionProofCycle({
    runInTransaction,
    client: engine,
    log: createCorpusProjectionPublicationLog(),
    family: "case_law",
    generation: V10,
    scope: subject(n),
    afterIndexId: null,
    testNow,
  });

/** The online proof drain of one subject at `testNow`, logged the same way. */
const drainAt = async (n: number, testNow: Date) =>
  await drainCorpusProjectionProofs({
    runInTransaction,
    client: engine,
    log: createCorpusProjectionPublicationLog(),
    family: "case_law",
    generation: V10,
    scope: subject(n),
    testNow,
  });

test("a refused stored-revision append is withdrawn with no delete, and its entity is reserved again", async () => {
  await fixture.seedShown(V7, 4);
  await desire(V10, 4);
  const [lease] = await reserve(V10, 4, revision(97), attemptedAt);
  if (lease === undefined) {
    panic("Expected the attempt to be reserved");
  }
  expect(await start(lease, attemptedAt)).toBe("started");
  expect(
    await runInTransaction(
      async (tx) =>
        await abandonCorpusProjectionAppendTx(tx, {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
          testNow: attemptedAt,
          errorMessage: "ingest service is unavailable (no shards available)",
          exit: { type: "refused" },
        }),
    ),
  ).toEqual({ status: "withdrawn" });
  expect(await intentOf(revision(97))).toEqual(
    expect.objectContaining({
      status: "withdrawn",
      barrier: attemptedAt,
      cleanupNotBefore: null,
    }),
  );
  // Nothing holds the entity: the next attempt is reserved at once, and the
  // cleanup queue has nothing of it.
  expect(
    (await reserve(V10, 4, revision(98))).map(({ intentId }) => intentId),
  ).toEqual([revision(98)]);
  expect(
    (
      await runInTransaction(
        async (tx) =>
          await claimCorpusProjectionCleanupTx(tx, {
            family: "case_law",
            generation: V10,
            scope: subject(4),
            indexId: routeOf(V10),
            limit: 8,
            leaseMs: 60_000,
          }),
      )
    ).leases,
  ).toEqual([]);
});

test("one drain censuses every index holding unknown appends, though no index holds anything provable", async () => {
  // Two entities on two routes of the generation, each with an append whose
  // response was lost and nothing of which was written.
  const otherRoute = `${V10}_cze`;
  for (const n of [6, 7]) {
    await fixture.seedShown(V7, n);
  }
  await desire(V10, 6);
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: V10,
    entityId: entityId(7),
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: fingerprint(1),
    desiredIndexId: otherRoute,
    updatedAt: QUEUED_AT,
  });
  await loseAppend(V10, 6, revision(101));
  await loseAppend(V10, 7, revision(102));
  held.set(revision(101), 0);
  held.set(revision(102), 0);
  // One revision on each route, so the drain has two indexes to walk.
  expect(
    (
      await db
        .select({ indexId: corpusIndexProjectionIntents.indexId })
        .from(corpusIndexProjectionIntents)
        .where(
          inArray(corpusIndexProjectionIntents.id, [
            revision(101),
            revision(102),
          ]),
        )
    )
      .map(({ indexId }) => indexId)
      .toSorted(),
  ).toEqual([routeOf(V10), otherRoute].toSorted());
  const barriers = await Promise.all(
    [revision(101), revision(102)].map(
      async (id) =>
        (await intentOf(id)).barrier ??
        panic("An unknown append has no barrier"),
    ),
  );
  const pastBarriers = new Date(
    Math.max(...barriers.map((barrier) => barrier.getTime())) + 1000,
  );

  const drained = await drainCorpusProjectionProofs({
    runInTransaction,
    client: engine,
    log: createCorpusProjectionPublicationLog(),
    family: "case_law",
    generation: V10,
    scope: CORPUS_PROJECTION_GENERATION_SCOPE,
    testNow: pastBarriers,
  });
  expect(drained.claimed).toBe(0);
  expect(drained.passes).toBeGreaterThanOrEqual(2);
  expect(drained.unknown).toMatchObject({ withdrawn: 2, waiting: 0 });
  for (const id of [revision(101), revision(102)]) {
    expect((await intentOf(id)).status).toBe("withdrawn");
  }
});

test("the proof drain withdraws an unknown stored-revision append found empty only once the engine's positions prove publication final past its barrier, and its documents appearing later reopen its cleanup", async () => {
  await fixture.seedShown(V7, 5);
  await desire(V10, 5);
  await loseAppend(V10, 5, revision(99));
  // Nothing of it was written after all.
  held.set(revision(99), 0);
  const { barrier, cleanupNotBefore } = await intentOf(revision(99));
  const appendBarrier = barrier ?? panic("An unknown append has no barrier");
  // Its cleanup waits until a census has had its look.
  expect(cleanupNotBefore).toEqual(
    corpusProjectionUnknownAppendCleanupNotBefore(appendBarrier, V10_MANIFEST),
  );
  const pastBarrier = new Date(appendBarrier.getTime() + 1000);

  // Empty, but the engine still holds written records it has not published,
  // or its positions cannot be read: it may still appear. Past its cleanup
  // instant no census looks again, and the cleanup deletes it.
  shardPositions = laggingShardPositions();
  expect((await drainAt(5, pastBarrier)).unknown).toMatchObject({
    waiting: 1,
    withdrawn: 0,
  });
  shardPositions = unknownShardPositions;
  const unread = await drainAt(5, pastBarrier);
  expect(unread.unknown).toMatchObject({ waiting: 1, withdrawn: 0 });
  expect(unread.publicationUnknown).toEqual([routeOf(V10)]);
  expect((await intentOf(revision(99))).status).toBe("cleanup_pending");

  // Every written record is published: empty now means never.
  shardPositions = caughtUpShardPositions;
  expect((await drainAt(5, pastBarrier)).unknown).toMatchObject({
    withdrawn: 1,
  });
  expect(await intentOf(revision(99))).toMatchObject({
    status: "withdrawn",
    cleanupNotBefore: null,
  });

  // The engine publishes it after all: the absent census sees it, the
  // revision goes back to cleanup, and its exact delete is issued.
  held.set(revision(99), 2);
  const census = await censusSettledCorpusProjections({
    runInTransaction,
    client: engine,
    family: "case_law",
    generation: V10,
    indexId: routeOf(V10),
    after: null,
    limit: 8,
  });
  if (census.isErr()) {
    panic("The fake engine refused a census");
  }
  expect(census.value.driftRevisions).toEqual([revision(99)]);
  await runInTransaction(
    async (tx) =>
      await reopenCorpusProjectionCleanupTx(tx, {
        intentIds: [revision(99)],
        indexId: routeOf(V10),
        errorMessage: "withdrawn revision observed in the index",
      }),
  );
  expect((await intentOf(revision(99))).status).toBe("cleanup_pending");
  await issueDelete(V10, 5, revision(99));
  expect(acceptedDeletes.some((query) => query.includes(revision(99)))).toBe(
    true,
  );
});

test("a census that finds documents of an unknown stored-revision append brings its cleanup forward", async () => {
  await fixture.seedShown(V7, 6);
  await desire(V10, 6);
  await loseAppend(V10, 6, revision(100));
  const { barrier } = await intentOf(revision(100));
  const censusAt = new Date(
    (barrier ?? panic("An unknown append has no barrier")).getTime() + 1000,
  );
  await proveAt(6, censusAt);
  expect(await intentOf(revision(100))).toEqual(
    expect.objectContaining({
      status: "cleanup_pending",
      cleanupNotBefore: censusAt,
    }),
  );
});
