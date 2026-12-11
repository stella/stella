import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  type CorpusIndexClient,
  CorpusIndexError,
  type CorpusIndexSettlementSplit,
} from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { censusAppliedCorpusProjections } from "@/api/lib/legal-search/corpus-index-projection-census";
import { repairAppliedCorpusProjectionDriftTx } from "@/api/lib/legal-search/corpus-index-projection-census-store";
import {
  claimCorpusProjectionCleanupSettlementTx,
  claimCorpusProjectionCleanupTx,
  type CorpusProjectionCleanupSettlementLease,
  CorpusProjectionCleanupSettlementProof,
  recordCorpusProjectionDeleteTx,
  recoverExpiredCorpusProjectionIntentsTx,
  releaseCorpusProjectionCleanupSettlementTx,
  reopenCorpusProjectionCleanupTx,
  settleCorpusProjectionCleanupTx,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import { CORPUS_INDEX_APPEND_CANCEL_REASON } from "@/api/lib/legal-search/corpus-index-projection-contract";
import { advanceCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  CORPUS_PROJECTION_APPEND_START_MARGIN_MS,
  corpusIndexAppendPublishDelayMs,
  corpusProjectionRevisionsQuery,
  proveCorpusProjectionRevisionsPresent,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import {
  advanceCorpusProjectionErasuresTx,
  CORPUS_PROJECTION_ERASURE_MAX_REVISIONS,
} from "@/api/lib/legal-search/corpus-index-projection-erasure-store";
import { corpusProjectionAppendPublishBarrier } from "@/api/lib/legal-search/corpus-index-projection-publish-fence";
import {
  abandonCorpusProjectionAppendTx,
  classifyCorpusProjectionReservationFailureTx,
  CORPUS_PROJECTION_HAND_BACK_BACKOFF_BASE_MS,
  CORPUS_PROJECTION_RETRY_BACKOFF_CAP_MS,
  type CorpusProjectionCancelDisposition,
  proveAcceptedCorpusProjectionAppendsTx,
  recordAcceptedCorpusProjectionAppendsTx,
  reserveCorpusProjectionIntentsTx,
  settleCorpusProjectionReservationsTx,
  startCorpusProjectionAppendBatchTx,
  startCorpusProjectionAppendTx,
  unparkCorpusProjectionAppendTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { logger } from "@/api/lib/observability/logger";
import { corpusProjectionMigrationDdl } from "@/api/tests/helpers/corpus-projection-migration-ddl";
import { proofTimingAt } from "@/api/tests/helpers/corpus-projection-publication";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  capturePgliteDatabaseBaseline,
  createTestPglite,
  type PgliteDatabaseBaseline,
  resetPgliteDatabase,
} from "@/api/tests/pglite-test-db";

/** The metastore instant a delete task receipt carries in these tests. */
/**
 * An append reservation's lease: an append starts only while its lease covers
 * the generation's start margin, so the fixtures reserve just past it.
 */
const LEASE_MS = CORPUS_PROJECTION_APPEND_START_MARGIN_MS + 15_000;
const DELETE_TASK_CREATED_AT = Temporal.Instant.from("2026-08-25T12:00:00Z");
const LATER_DELETE_TASK_CREATED_AT = Temporal.Instant.from(
  "2026-08-25T12:05:00Z",
);
const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000201",
);
const DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-000000000202",
);
const FIRST_INTENT_ID = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000203",
);
const FIRST_LEASE_TOKEN = "0198e331-e578-7000-8000-000000000204";
const CLEANUP_LEASE_TOKEN = "0198e331-e578-7000-8000-000000000205";
const REOPEN_CLEANUP_LEASE_TOKEN = "0198e331-e578-7000-8000-000000000212";
const SECOND_INTENT_ID = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000206",
);
const SECOND_LEASE_TOKEN = "0198e331-e578-7000-8000-000000000207";
const ERASE_DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-000000000208",
);
const POL_DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-000000000214",
);
const POL_INTENT_ID = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000215",
);
const POL_LEASE_TOKEN = "0198e331-e578-7000-8000-000000000216";
const ERASE_READY_DECISION_ID = toSafeId<"caseLawDecision">(
  "0198e331-e578-7000-8000-000000000213",
);
const ERASE_INTENT_ID = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000209",
);
const ERASE_LEASE_TOKEN = "0198e331-e578-7000-8000-000000000210";
const ERASE_CLEANUP_TOKEN = "0198e331-e578-7000-8000-000000000211";
const FIRST_FINGERPRINT = "a".repeat(64);
const SECOND_FINGERPRINT = "b".repeat(64);
const INDEX_ID = "case_law_v5_cs_sk";

/** The real census over one exact engine bucket for one revision. */
const appendPresenceCensus = async ({
  intentId,
  indexId,
}: {
  intentId: SafeId<"corpusIndexProjectionIntent">;
  indexId: string;
}) => {
  const census = await proveCorpusProjectionRevisionsPresent({
    client: {
      aggregate: async () =>
        Result.ok({
          projection_revisions: {
            buckets: [{ key: intentId, doc_count: 1 }],
            doc_count_error_upper_bound: 0,
            sum_other_doc_count: 0,
          },
        }),
    },
    indexId,
    expected: [{ revision: intentId, documentCount: 1 }],
  });
  if (census.isErr() || census.value.proofs.length !== 1) {
    return panic("Expected an exact census to prove presence");
  }
  return census.value;
};

type AppendLease = {
  intentId: SafeId<"corpusIndexProjectionIntent">;
  indexId: string;
  leaseToken: string;
};

const acceptAppend = async (
  tx: Transaction,
  { lease, testNow }: { lease: AppendLease; testNow?: Date | undefined },
) =>
  (
    await recordAcceptedCorpusProjectionAppendsTx(tx, {
      accepted: [
        {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
          documentCount: 1,
        },
      ],
      delivery: { type: "ingest_api" },
      testNow,
    })
  ).at(0);

/** An exact census proving one committed revision, at `testNow`. */
const proveAppend = async (
  tx: Transaction,
  { lease, testNow }: { lease: AppendLease; testNow?: Date },
) =>
  (
    await proveAcceptedCorpusProjectionAppendsTx(tx, {
      indexId: lease.indexId,
      census: await appendPresenceCensus(lease),
      timing: await proofTimingAt(tx, { testNow }),
      testNow,
    })
  ).at(0);

const storedPublishBarrier = async (
  tx: Transaction,
  intentId: SafeId<"corpusIndexProjectionIntent">,
): Promise<Date> => {
  const row = (
    await tx
      .select({ barrier: corpusIndexProjectionIntents.appendPublishBarrierAt })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.id, intentId))
  ).at(0);
  return row?.barrier ?? panic("Expected a stored publish barrier");
};

/**
 * The executor's sequence and the prover's: record the engine's acceptance at
 * `acceptedAt`, then prove the revision exactly at its stored publish barrier.
 */
const acceptAndProveAppend = async (
  tx: Transaction,
  { lease, acceptedAt }: { lease: AppendLease; acceptedAt?: Date },
) => {
  const recorded = await acceptAppend(tx, { lease, testNow: acceptedAt });
  if (recorded?.status !== "accepted") {
    return recorded;
  }
  return await proveAppend(tx, {
    lease,
    testNow: await storedPublishBarrier(tx, lease.intentId),
  });
};
const POL_INDEX_ID = "case_law_v5_pol";
const INITIAL_RUNNABLE_AT = new Date("2026-08-25T00:00:00.000Z");

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let baseline: PgliteDatabaseBaseline;

const clearDecisionIntents = async (): Promise<void> => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1937007986, 1)`);
    await tx
      .update(corpusIndexGenerations)
      .set({ status: "retiring" })
      .where(eq(corpusIndexGenerations.generation, "case_law_v5"));
    await tx
      .delete(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.entityId, DECISION_ID));
    await tx
      .update(corpusIndexGenerations)
      .set({ status: "building" })
      .where(eq(corpusIndexGenerations.generation, "case_law_v5"));
  });
};

const setDatabaseClock = async (now: Date): Promise<void> => {
  await db.execute(
    sql.raw(`
      CREATE OR REPLACE FUNCTION public.clock_timestamp()
      RETURNS timestamptz
      LANGUAGE sql
      VOLATILE
      AS $$ SELECT '${now.toISOString()}'::timestamptz $$
    `),
  );
};

/**
 * A clock that moves between reads. Anything that reads it once per
 * transaction sees `first`; a second read inside the same transaction sees
 * `later`, which is how a statement that re-evaluates `clock_timestamp()`
 * gives itself away.
 */
const setAdvancingDatabaseClock = async (
  first: Date,
  later: Date,
): Promise<void> => {
  await db.execute(
    sql.raw(
      `CREATE TABLE IF NOT EXISTS public.test_clock_reads (reads integer NOT NULL)`,
    ),
  );
  await db.execute(sql.raw(`DELETE FROM public.test_clock_reads`));
  await db.execute(sql.raw(`INSERT INTO public.test_clock_reads VALUES (0)`));
  await db.execute(
    sql.raw(`
      CREATE OR REPLACE FUNCTION public.clock_timestamp()
      RETURNS timestamptz
      LANGUAGE plpgsql
      VOLATILE
      AS $$
      DECLARE read_count integer;
      BEGIN
        UPDATE public.test_clock_reads SET reads = reads + 1 RETURNING reads INTO read_count;
        RETURN CASE
          WHEN read_count <= 1 THEN '${first.toISOString()}'::timestamptz
          ELSE '${later.toISOString()}'::timestamptz
        END;
      END $$
    `),
  );
};

const withDatabaseClock = async <T>(
  operation: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL search_path = public, pg_catalog`);
    return await operation(asTestRaw<Transaction>(tx));
  });

type SettlementTestClient = Pick<
  CorpusIndexClient,
  "readDeleteSettlements" | "search"
>;

const settledProjectionClient = {
  readDeleteSettlements: async ({ tasks }) =>
    Result.ok(
      tasks.map(({ requiredOpstamp }) =>
        Result.ok({
          requiredOpstamp,
          provingSplits: 1,
          excludedSplits: 0,
          laggingSplits: 0,
          minAppliedOpstamp: requiredOpstamp,
          settled: true,
          laggingProvingSplits: [],
          laggingExcludedSplits: [],
        }),
      ),
    ),
  search: async () => Result.ok({ numHits: 0, hits: [], snippets: [] }),
} satisfies SettlementTestClient;

const verifyOneSettlement = async (
  settlementClient: SettlementTestClient,
  lease: CorpusProjectionCleanupSettlementLease,
) => {
  const verdicts = await CorpusProjectionCleanupSettlementProof.verifyAll({
    client: settlementClient,
    indexId: lease.indexId,
    leases: [lease],
  });
  expect(verdicts.map((verdict) => verdict.lease)).toEqual([lease]);
  return verdicts.at(0)?.result ?? panic("Expected one verdict for one lease");
};

const verifySettlement = async ({
  intentIds,
  deleteOpstamp,
}: {
  intentIds: readonly SafeId<"corpusIndexProjectionIntent">[];
  deleteOpstamp: number;
}) => {
  const lease = (
    await db.transaction(
      async (tx) =>
        await claimCorpusProjectionCleanupSettlementTx(
          asTestRaw<Transaction>(tx),
          {
            family: "case_law",
            generation: "case_law_v5",
            indexId: INDEX_ID,
            limit: 10,
            taskLimit: 1,
            leaseMs: 60_000,
          },
        ),
    )
  ).at(0);
  if (lease === undefined) {
    return panic("Expected a projection settlement lease");
  }
  expect(lease.intentIds).toEqual(intentIds);
  expect(lease.deleteOpstamp).toBe(deleteOpstamp);
  const result = await verifyOneSettlement(settledProjectionClient, lease);
  if (result.isErr()) {
    return panic("Projection settlement verification failed", result.error);
  }
  if (result.value.status !== "verified") {
    return panic("Projection settlement unexpectedly remained pending");
  }
  return result.value.proof;
};

const installProjectionMigrationDdl = async (): Promise<void> => {
  for (const ddl of await corpusProjectionMigrationDdl()) {
    // db-await-in-loop: DDL applies in migration order
    await db.execute(sql.raw(ddl));
  }
};

const seedDatabase = async (): Promise<void> => {
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "projection-store-test",
    name: "Projection store test",
  });
  await db.insert(caseLawDecisions).values({
    id: DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "1 A 1/2026",
    court: "Test court",
    country: "CZE",
    language: "cs",
    contentHash: "c".repeat(64),
    projectionEpoch: 1n,
  });
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: "case_law_v5",
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: "case_law_v5",
    entityId: DECISION_ID,
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: FIRST_FINGERPRINT,
    desiredIndexId: INDEX_ID,
    updatedAt: INITIAL_RUNNABLE_AT,
  });
};

beforeAll(async () => {
  client = await createTestPglite();
  await optOutOfCorpusProjectionSeedingGuard(client, {
    reason:
      "Exercises the projection store, executor and serving pipeline on canonical rows and desired states this suite stands up as fixtures; no desired writer runs here, and the writer suites keep the guard.",
  });
  db = drizzle({ client });
  await installProjectionMigrationDdl();
  baseline = await capturePgliteDatabaseBaseline(client);
  await seedDatabase();
});

beforeEach(async () => {
  await resetPgliteDatabase(client, baseline);
  await seedDatabase();
});

afterAll(async () => {
  await client.close();
});

test("a subject-scoped reservation cannot claim another pending decision", async () => {
  await db.insert(caseLawDecisions).values({
    id: ERASE_DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "2 A 2/2026",
    court: "Test court",
    country: "CZE",
    language: "cs",
    contentHash: "d".repeat(64),
    projectionEpoch: 1n,
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: "case_law_v5",
    entityId: ERASE_DECISION_ID,
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: SECOND_FINGERPRINT,
    desiredIndexId: INDEX_ID,
    updatedAt: INITIAL_RUNNABLE_AT,
  });

  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        scope: { type: "subjects", entityIds: [ERASE_DECISION_ID] },
        limit: 10,
        leaseMs: LEASE_MS,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );

  expect(leases.map(({ entityId }) => entityId)).toEqual([ERASE_DECISION_ID]);
  expect(
    await db
      .select({ entityId: corpusIndexProjectionIntents.entityId })
      .from(corpusIndexProjectionIntents),
  ).toEqual([{ entityId: ERASE_DECISION_ID }]);
});

test("a route-scoped reservation claims only its desired physical index", async () => {
  await db.insert(caseLawDecisions).values({
    id: POL_DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "III SA/Wa 1/2026",
    court: "Test court",
    country: "POL",
    language: "pl",
    contentHash: "d".repeat(64),
    projectionEpoch: 1n,
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: "case_law_v5",
    entityId: POL_DECISION_ID,
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: SECOND_FINGERPRINT,
    desiredIndexId: POL_INDEX_ID,
    updatedAt: INITIAL_RUNNABLE_AT,
  });

  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        scope: { type: "route", indexId: POL_INDEX_ID },
        limit: 10,
        leaseMs: LEASE_MS,
        newIntentId: () => POL_INTENT_ID,
        newLeaseToken: () => POL_LEASE_TOKEN,
      }),
  );

  expect(
    leases.map(({ entityId, indexId }) => ({ entityId, indexId })),
  ).toEqual([{ entityId: POL_DECISION_ID, indexId: POL_INDEX_ID }]);
  expect(
    await db
      .select({ entityId: corpusIndexProjectionIntents.entityId })
      .from(corpusIndexProjectionIntents),
  ).toEqual([{ entityId: POL_DECISION_ID }]);
});

test("a reservation that loses the append-epoch election returns no lease", async () => {
  await db.execute(
    sql.raw(`
      CREATE FUNCTION inject_competing_projection_reservation()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      BEGIN
        IF pg_trigger_depth() = 1 THEN
          INSERT INTO corpus_index_projection_intents (
            id,
            family,
            generation,
            entity_id,
            epoch,
            fingerprint,
            index_id,
            status,
            lease_token,
            lease_expires_at
          ) VALUES (
            '${SECOND_INTENT_ID}',
            NEW.family,
            NEW.generation,
            NEW.entity_id,
            NEW.epoch,
            NEW.fingerprint,
            NEW.index_id,
            'reserved',
            '${SECOND_LEASE_TOKEN}',
            NEW.lease_expires_at
          );
        END IF;
        RETURN NEW;
      END;
      $$;
    `),
  );
  await db.execute(
    sql.raw(`
      CREATE TRIGGER inject_competing_projection_reservation
      BEFORE INSERT ON corpus_index_projection_intents
      FOR EACH ROW
      EXECUTE FUNCTION inject_competing_projection_reservation();
    `),
  );

  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );

  expect(leases).toEqual([]);
  expect(
    await db
      .select({ id: corpusIndexProjectionIntents.id })
      .from(corpusIndexProjectionIntents),
  ).toEqual([{ id: SECOND_INTENT_ID }]);
});

test("an unregistered route fails before reservation mutates state", async () => {
  // bun-types declares `.rejects.toThrow` as void, so awaiting it trips
  // type-aware lint; capture the rejection explicitly instead.
  const rejection: unknown = await db
    .transaction(async (tx) =>
      reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        scope: { type: "route", indexId: "case_law_v5_rou" },
        limit: 10,
        leaseMs: LEASE_MS,
      }),
    )
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(rejection).toMatchObject({
    message:
      "Corpus index id is not a manifest route: case_law_v5/case_law_v5_rou",
  });
  expect(await db.select().from(corpusIndexProjectionIntents)).toEqual([]);
});

test("a subject-scoped erasure cannot apply another erased decision", async () => {
  await db.insert(caseLawDecisions).values({
    id: ERASE_DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "2 A 2/2026",
    court: "Test court",
    country: "CZE",
    language: "cs",
    contentHash: "d".repeat(64),
    projectionEpoch: 1n,
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: "case_law_v5",
    entityId: ERASE_DECISION_ID,
    desiredAction: "erase",
    desiredEpoch: 1n,
    updatedAt: INITIAL_RUNNABLE_AT,
  });
  await db
    .update(caseLawDecisions)
    .set({ projectionEpoch: 2n })
    .where(eq(caseLawDecisions.id, DECISION_ID));
  await db
    .update(corpusIndexProjectionStates)
    .set({
      desiredAction: "erase",
      desiredEpoch: 2n,
      desiredFingerprint: null,
      desiredIndexId: null,
    })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));

  const result = await db.transaction(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        scope: { type: "subjects", entityIds: [ERASE_DECISION_ID] },
        limit: 10,
      }),
  );

  expect(result.appliedEntityIds).toEqual([ERASE_DECISION_ID]);
  expect(
    await db
      .select({
        entityId: corpusIndexProjectionStates.entityId,
        appliedAction: corpusIndexProjectionStates.appliedAction,
      })
      .from(corpusIndexProjectionStates)
      .orderBy(corpusIndexProjectionStates.entityId),
  ).toEqual([
    { entityId: DECISION_ID, appliedAction: null },
    { entityId: ERASE_DECISION_ID, appliedAction: "erase" },
  ]);
});

test("subject-scoped cleanup and settlement cannot claim another revision", async () => {
  const cleanupAt = new Date("2026-08-25T00:00:00.000Z");
  await db.insert(caseLawDecisions).values({
    id: ERASE_DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "2 A 2/2026",
    court: "Test court",
    country: "CZE",
    language: "cs",
    contentHash: "d".repeat(64),
    projectionEpoch: 1n,
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: "case_law_v5",
    entityId: ERASE_DECISION_ID,
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: SECOND_FINGERPRINT,
    desiredIndexId: INDEX_ID,
    updatedAt: INITIAL_RUNNABLE_AT,
  });
  await db.execute(
    sql`ALTER TABLE corpus_index_projection_intents DISABLE TRIGGER corpus_index_projection_intents_insert_guard`,
  );
  await db.insert(corpusIndexProjectionIntents).values([
    {
      id: FIRST_INTENT_ID,
      family: "case_law",
      generation: "case_law_v5",
      entityId: DECISION_ID,
      epoch: 1n,
      fingerprint: FIRST_FINGERPRINT,
      indexId: INDEX_ID,
      status: "cleanup_pending",
      appendStartedAt: cleanupAt,
      appendPublishBarrierAt: cleanupAt,
      cleanupNotBefore: cleanupAt,
    },
    {
      id: SECOND_INTENT_ID,
      family: "case_law",
      generation: "case_law_v5",
      entityId: ERASE_DECISION_ID,
      epoch: 1n,
      fingerprint: SECOND_FINGERPRINT,
      indexId: INDEX_ID,
      status: "cleanup_pending",
      appendStartedAt: cleanupAt,
      appendPublishBarrierAt: cleanupAt,
      cleanupNotBefore: cleanupAt,
    },
  ]);
  await db.execute(
    sql`ALTER TABLE corpus_index_projection_intents ENABLE TRIGGER corpus_index_projection_intents_insert_guard`,
  );

  const cleanup = await db.transaction(
    async (tx) =>
      (
        await claimCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          scope: { type: "subjects", entityIds: [ERASE_DECISION_ID] },
          limit: 10,
          leaseMs: 60_000,
          newLeaseToken: () => CLEANUP_LEASE_TOKEN,
        })
      ).leases,
  );
  expect(cleanup.map(({ intentId }) => intentId)).toEqual([SECOND_INTENT_ID]);
  await db.transaction(
    async (tx) =>
      await recordCorpusProjectionDeleteTx(asTestRaw<Transaction>(tx), {
        intentIds: [SECOND_INTENT_ID],
        indexId: INDEX_ID,
        leaseToken: CLEANUP_LEASE_TOKEN,
        deleteOpstamp: 42,
        deleteTaskCreatedAt: DELETE_TASK_CREATED_AT,
      }),
  );

  const settlement = await db.transaction(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(
        asTestRaw<Transaction>(tx),
        {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          scope: { type: "subjects", entityIds: [ERASE_DECISION_ID] },
          limit: 10,
          taskLimit: 1,
          leaseMs: 60_000,
          newLeaseToken: () => ERASE_CLEANUP_TOKEN,
        },
      ),
  );
  expect(settlement.at(0)?.intentIds).toEqual([SECOND_INTENT_ID]);
  expect(
    await db
      .select({
        id: corpusIndexProjectionIntents.id,
        status: corpusIndexProjectionIntents.status,
      })
      .from(corpusIndexProjectionIntents)
      .orderBy(corpusIndexProjectionIntents.id),
  ).toEqual([
    { id: FIRST_INTENT_ID, status: "cleanup_pending" },
    { id: SECOND_INTENT_ID, status: "cleanup_committed" },
  ]);
});

test("subject-scoped recovery cannot cancel another expired reservation", async () => {
  const expiredAt = new Date("2026-08-25T00:00:00.000Z");
  await db.insert(caseLawDecisions).values({
    id: ERASE_DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "2 A 2/2026",
    court: "Test court",
    country: "CZE",
    language: "cs",
    contentHash: "d".repeat(64),
    projectionEpoch: 1n,
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: "case_law_v5",
    entityId: ERASE_DECISION_ID,
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: SECOND_FINGERPRINT,
    desiredIndexId: INDEX_ID,
    updatedAt: INITIAL_RUNNABLE_AT,
  });
  await db.insert(corpusIndexProjectionIntents).values([
    {
      id: FIRST_INTENT_ID,
      family: "case_law",
      generation: "case_law_v5",
      entityId: DECISION_ID,
      epoch: 1n,
      fingerprint: FIRST_FINGERPRINT,
      indexId: INDEX_ID,
      status: "reserved",
      leaseToken: FIRST_LEASE_TOKEN,
      leaseExpiresAt: expiredAt,
    },
    {
      id: SECOND_INTENT_ID,
      family: "case_law",
      generation: "case_law_v5",
      entityId: ERASE_DECISION_ID,
      epoch: 1n,
      fingerprint: SECOND_FINGERPRINT,
      indexId: INDEX_ID,
      status: "reserved",
      leaseToken: SECOND_LEASE_TOKEN,
      leaseExpiresAt: expiredAt,
    },
  ]);

  const recovered = await db.transaction(
    async (tx) =>
      await recoverExpiredCorpusProjectionIntentsTx(
        asTestRaw<Transaction>(tx),
        {
          family: "case_law",
          generation: "case_law_v5",
          scope: { type: "subjects", entityIds: [ERASE_DECISION_ID] },
          limit: 10,
        },
      ),
  );

  expect(recovered).toEqual([
    { intentId: SECOND_INTENT_ID, status: "reserved" },
  ]);
  expect(
    await db
      .select({
        id: corpusIndexProjectionIntents.id,
        status: corpusIndexProjectionIntents.status,
      })
      .from(corpusIndexProjectionIntents)
      .orderBy(corpusIndexProjectionIntents.id),
  ).toEqual([
    { id: FIRST_INTENT_ID, status: "reserved" },
    { id: SECOND_INTENT_ID, status: "cancelled" },
  ]);
});

test("retry classification defers poison work, then blocks the exhausted desired state", async () => {
  const startedAt = new Date("2026-08-25T12:00:00.000Z");
  await db.insert(caseLawDecisions).values({
    id: ERASE_DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "2 A 2/2026",
    court: "Test court",
    country: "CZE",
    language: "cs",
    contentHash: "d".repeat(64),
    projectionEpoch: 1n,
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: "case_law_v5",
    entityId: ERASE_DECISION_ID,
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: SECOND_FINGERPRINT,
    desiredIndexId: INDEX_ID,
    updatedAt: INITIAL_RUNNABLE_AT,
  });
  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: startedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  const lease = leases.at(0) ?? panic("Expected projection lease");
  expect(
    await db.transaction(
      async (tx) =>
        await classifyCorpusProjectionReservationFailureTx(
          asTestRaw<Transaction>(tx),
          {
            intentId: lease.intentId,
            leaseToken: lease.leaseToken,
            failure: {
              status: "retry_scheduled",
              kind: "payload_unavailable",
              retryDelayMs: 60_000,
              maxAttempts: 2,
              message: "canonical payload is temporarily unavailable",
            },
            testNow: startedAt,
          },
        ),
    ),
  ).toBe("retry_scheduled");

  const state = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state.at(0)).toEqual({
    workStatus: "retry_scheduled",
    retryNotBefore: new Date("2026-08-25T12:01:00.000Z"),
    failureAttempts: 1,
  });
  const laterWork = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: new Date("2026-08-25T12:00:59.999Z"),
        newIntentId: () => SECOND_INTENT_ID,
        newLeaseToken: () => SECOND_LEASE_TOKEN,
      }),
  );
  expect(laterWork.map(({ entityId }) => entityId)).toEqual([
    ERASE_DECISION_ID,
  ]);
  const retried = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: new Date("2026-08-25T12:01:00.000Z"),
        newIntentId: () => ERASE_INTENT_ID,
        newLeaseToken: () => ERASE_LEASE_TOKEN,
      }),
  );
  expect(retried.map(({ entityId }) => entityId)).toEqual([DECISION_ID]);
  const retriedLease =
    retried.at(0) ?? panic("Expected retry projection lease");
  expect(
    await db.transaction(
      async (tx) =>
        await classifyCorpusProjectionReservationFailureTx(
          asTestRaw<Transaction>(tx),
          {
            intentId: retriedLease.intentId,
            leaseToken: retriedLease.leaseToken,
            failure: {
              status: "retry_scheduled",
              kind: "payload_unavailable",
              retryDelayMs: 60_000,
              maxAttempts: 2,
              message: "canonical payload remains unavailable",
            },
            testNow: new Date("2026-08-25T12:01:00.000Z"),
          },
        ),
    ),
  ).toBe("blocked");
  expect(
    await db
      .select({
        workStatus: corpusIndexProjectionStates.workStatus,
        retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
        failureAttempts: corpusIndexProjectionStates.failureAttempts,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID)),
  ).toEqual([
    { workStatus: "blocked", retryNotBefore: null, failureAttempts: 2 },
  ]);
});

/** Reserve the entity's next revision at `at` and fail it with `delayMs`. */
const failNextRevision = async (at: Date, delayMs: number) => {
  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: at,
      }),
  );
  const lease = leases.at(0) ?? panic("Expected the retried revision");
  expect(
    await db.transaction(
      async (tx) =>
        await classifyCorpusProjectionReservationFailureTx(
          asTestRaw<Transaction>(tx),
          {
            intentId: lease.intentId,
            leaseToken: lease.leaseToken,
            failure: {
              status: "retry_scheduled",
              kind: "payload_unavailable",
              retryDelayMs: delayMs,
              maxAttempts: 10,
              message: "canonical payload is temporarily unavailable",
            },
            testNow: at,
          },
        ),
    ),
  ).toBe("retry_scheduled");
  const [state] = await db
    .select({ retryNotBefore: corpusIndexProjectionStates.retryNotBefore })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  return state?.retryNotBefore ?? panic("Expected a scheduled retry");
};

test("each retry of the same desired state waits twice as long as the last", async () => {
  let at = new Date("2026-08-25T12:00:00.000Z");
  const waits: number[] = [];
  for (let failure = 0; failure < 4; failure += 1) {
    // db-await-in-loop: each failure reserves the retry the previous one scheduled
    const retryAt = await failNextRevision(at, 60_000);
    waits.push(retryAt.getTime() - at.getTime());
    at = retryAt;
  }
  expect(waits).toEqual([60_000, 120_000, 240_000, 480_000]);
  // Each wait issued one revision, not one per pass over the queue.
  expect(
    await db
      .select({ id: corpusIndexProjectionIntents.id })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.entityId, DECISION_ID)),
  ).toHaveLength(4);
});

test("a doubling retry waits at most the backoff cap", async () => {
  let at = new Date("2026-08-25T12:00:00.000Z");
  const waits: number[] = [];
  for (let failure = 0; failure < 5; failure += 1) {
    // db-await-in-loop: each failure reserves the retry the previous one scheduled
    const retryAt = await failNextRevision(at, 3_600_000);
    waits.push(retryAt.getTime() - at.getTime());
    at = retryAt;
  }
  const cap = CORPUS_PROJECTION_RETRY_BACKOFF_CAP_MS;
  expect(waits).toEqual([3_600_000, 7_200_000, 14_400_000, cap, cap]);
});

test("a policy delay above the backoff cap is kept and not doubled", async () => {
  const delay = CORPUS_PROJECTION_RETRY_BACKOFF_CAP_MS + 3_600_000;
  let at = new Date("2026-08-25T12:00:00.000Z");
  const waits: number[] = [];
  for (let failure = 0; failure < 2; failure += 1) {
    // db-await-in-loop: each failure reserves the retry the previous one scheduled
    const retryAt = await failNextRevision(at, delay);
    waits.push(retryAt.getTime() - at.getTime());
    at = retryAt;
  }
  expect(waits).toEqual([delay, delay]);
});

/** One pass over the generation at `at`: what it reserved. */
const reservePass = async (at: Date) =>
  await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: at,
      }),
  );

const settleAt = async (
  leases: Awaited<ReturnType<typeof reservePass>>,
  disposition: CorpusProjectionCancelDisposition,
  at: Date,
) =>
  await db.transaction(
    async (tx) =>
      await settleCorpusProjectionReservationsTx(asTestRaw<Transaction>(tx), {
        leases,
        disposition,
        testNow: at,
      }),
  );

const decisionState = async () =>
  (
    await db
      .select({
        workStatus: corpusIndexProjectionStates.workStatus,
        retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
        failureAttempts: corpusIndexProjectionStates.failureAttempts,
        noProgressAttempts: corpusIndexProjectionStates.noProgressAttempts,
        lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID))
  ).at(0) ?? panic("Expected the decision's state");

const readCancelReasons = async () =>
  await db
    .select({ lastError: corpusIndexProjectionIntents.lastError })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.entityId, DECISION_ID));

const HANDED_BACK = {
  type: "handed_back",
  reason: "cycle_exit",
  message: "the cycle left before it started the revision",
} as const satisfies CorpusProjectionCancelDisposition;

test("passes that hand an entity back issue one revision per doubling backoff, not one per pass", async () => {
  const startedAt = new Date("2026-08-25T12:00:00.000Z").getTime();
  const passes = 600;
  let reserved = 0;
  for (let pass = 0; pass < passes; pass += 1) {
    // Every second for ten minutes, each pass handing back what it took.
    const at = new Date(startedAt + pass * 1000);
    // db-await-in-loop: each pass sees the backoff the one before it set
    const leases = await reservePass(at);
    reserved += leases.length;
    // db-await-in-loop: the pass hands back what it reserved
    await settleAt(leases, HANDED_BACK, at);
  }
  // 5 s, 10 s, 20 s ... doubling: due at 0, 5, 15, 35, 75, 155, 315 s.
  expect(reserved).toBe(7);
  expect(
    await db
      .select({ id: corpusIndexProjectionIntents.id })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.entityId, DECISION_ID)),
  ).toHaveLength(7);
  expect(await decisionState()).toEqual({
    workStatus: "retry_scheduled",
    // The seventh pass in a row without progress waits the seventh step.
    retryNotBefore: new Date(
      startedAt +
        315_000 +
        CORPUS_PROJECTION_HAND_BACK_BACKOFF_BASE_MS * 2 ** 6,
    ),
    // A pass without progress is never charged toward a quarantine.
    failureAttempts: 0,
    noProgressAttempts: 7,
    lastFailureKind: "handed_back",
  });
});

test("an expired reservation the sweep reclaims backs its state off, doubling, instead of being reserved again at once", async () => {
  const sweepAt = async (at: Date) => {
    await setDatabaseClock(at);
    return await db.transaction(
      async (tx) =>
        await recoverExpiredCorpusProjectionIntentsTx(testTransaction(tx), {
          family: "case_law",
          generation: "case_law_v5",
          limit: 1,
          testNow: at,
        }),
    );
  };
  let at = new Date("2026-08-25T12:00:00.000Z").getTime();
  for (let round = 1; round <= 6; round += 1) {
    // db-await-in-loop: each round reserves what the last one's backoff let due
    const [lease] = await reservePass(new Date(at));
    const { intentId } = lease ?? panic("The due state was not reserved");
    // The run never starts it; the lease runs out and the sweep takes it.
    at += LEASE_MS;
    // db-await-in-loop: the sweep sees the lease this round reserved
    expect(await sweepAt(new Date(at))).toEqual([
      { intentId, status: "reserved" },
    ]);
    const waitMs =
      CORPUS_PROJECTION_HAND_BACK_BACKOFF_BASE_MS * 2 ** (round - 1);
    // db-await-in-loop: the state the sweep left
    expect(await decisionState()).toEqual({
      workStatus: "retry_scheduled",
      retryNotBefore: new Date(at + waitMs),
      failureAttempts: 0,
      noProgressAttempts: round,
      lastFailureKind: "handed_back",
    });
    // Not due yet: the next turn takes nothing.
    // db-await-in-loop: a turn right after the sweep
    expect(await reservePass(new Date(at + waitMs - 1))).toEqual([]);
    at += waitMs;
  }
  expect(await readCancelReasons()).toEqual(
    Array.from({ length: 6 }, () => ({
      lastError: CORPUS_INDEX_APPEND_CANCEL_REASON.leaseExpired,
    })),
  );
});

test("a superseded cancel of a state that still wants the revision backs it off and counts it", async () => {
  const at = new Date("2026-08-25T12:00:00.000Z");
  const leases = await reservePass(at);
  expect(
    await settleAt(
      leases,
      {
        type: "superseded",
        message: "projection material is no longer current",
      },
      at,
    ),
  ).toEqual({ cancelled: 1, leaseLost: 0, backedOff: 1, notSuperseded: 1 });
  expect(await decisionState()).toMatchObject({
    workStatus: "retry_scheduled",
    retryNotBefore: new Date(
      at.getTime() + CORPUS_PROJECTION_HAND_BACK_BACKOFF_BASE_MS,
    ),
    noProgressAttempts: 1,
  });
  expect(await reservePass(at)).toEqual([]);
});

test("a hand-back of a state waiting out a failure keeps the failure and the later wait", async () => {
  const at = new Date("2026-08-25T12:00:00.000Z");
  // A charged failure an hour out, then a pass that reserves it once due.
  const failedUntil = await failNextRevision(at, 3_600_000);
  const leases = await reservePass(failedUntil);
  await settleAt(leases, HANDED_BACK, failedUntil);
  expect(await decisionState()).toEqual({
    workStatus: "retry_scheduled",
    retryNotBefore: new Date(
      failedUntil.getTime() + CORPUS_PROJECTION_HAND_BACK_BACKOFF_BASE_MS,
    ),
    failureAttempts: 1,
    noProgressAttempts: 1,
    lastFailureKind: "payload_unavailable",
  });
  // A hand-back never shortens a longer wait the state already holds.
  await db
    .update(corpusIndexProjectionStates)
    .set({ retryNotBefore: new Date(failedUntil.getTime() + 600_000) })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  const due = new Date(failedUntil.getTime() + 600_000);
  const again = await reservePass(due);
  await db
    .update(corpusIndexProjectionStates)
    .set({ retryNotBefore: new Date(due.getTime() + 3_600_000) })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  await settleAt(again, HANDED_BACK, due);
  expect(await decisionState()).toMatchObject({
    retryNotBefore: new Date(due.getTime() + 3_600_000),
    noProgressAttempts: 2,
    lastFailureKind: "payload_unavailable",
  });
});

test("a cancel whose state moved past the revision leaves the moved state runnable", async () => {
  const at = new Date("2026-08-25T12:00:00.000Z");
  const leases = await reservePass(at);
  // A canonical change moves the state to a new epoch past the reservation.
  await db.transaction(async (tx) => {
    await advanceCorpusProjectionDesiredStateTx(asTestRaw<Transaction>(tx), {
      family: "case_law",
      entityId: DECISION_ID,
    });
  });
  expect(
    await settleAt(
      leases,
      {
        type: "superseded",
        message: "projection material is no longer current",
      },
      at,
    ),
  ).toEqual({ cancelled: 1, leaseLost: 0, backedOff: 0, notSuperseded: 0 });
  expect(await decisionState()).toMatchObject({
    workStatus: "eligible",
    noProgressAttempts: 0,
  });
});

test("failure classification locks projection state before its intent", async () => {
  const classifiedAt = new Date("2026-08-25T12:00:00.000Z");
  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: classifiedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  const lease = leases.at(0) ?? panic("Expected projection lease");
  const statements: string[] = [];
  const loggedDb = drizzle({
    client,
    logger: {
      logQuery(query) {
        statements.push(query);
      },
    },
  });
  expect(
    await loggedDb.transaction(
      async (tx) =>
        await classifyCorpusProjectionReservationFailureTx(
          asTestRaw<Transaction>(tx),
          {
            intentId: lease.intentId,
            leaseToken: lease.leaseToken,
            failure: {
              status: "blocked",
              kind: "revision_too_large",
              message: "payload exceeds the structural ceiling",
            },
            testNow: classifiedAt,
          },
        ),
    ),
  ).toBe("blocked");
  const stateLock = statements.findIndex(
    (query) =>
      query.includes('from "corpus_index_projection_states"') &&
      query.includes("for update"),
  );
  const intentLock = statements.findIndex(
    (query) =>
      query.includes('from "corpus_index_projection_intents"') &&
      query.includes("for update"),
  );
  expect(stateLock).toBeGreaterThanOrEqual(0);
  expect(intentLock).toBeGreaterThan(stateLock);
});

test("unknown append cleanup starts its barrier at append start", async () => {
  const appendStartedAt = new Date("2026-08-25T12:00:00.000Z");
  const failureObservedAt = new Date("2026-08-25T12:00:10.000Z");
  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: 5 * 60_000,
        testNow: appendStartedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  const lease = leases.at(0) ?? panic("Expected projection lease");
  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
          testNow: appendStartedAt,
        }),
    ),
  ).toBe("started");
  expect(
    await db.transaction(
      async (tx) =>
        await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
          testNow: failureObservedAt,
          errorMessage: "append response was lost",
          exit: { type: "unknown", rejection: "unknown", fault: "document" },
        }),
    ),
  ).toEqual({ status: "cleanup_pending" });

  const intents = await db
    .select({
      appendStartedAt: corpusIndexProjectionIntents.appendStartedAt,
      appendPublishBarrierAt:
        corpusIndexProjectionIntents.appendPublishBarrierAt,
      cleanupNotBefore: corpusIndexProjectionIntents.cleanupNotBefore,
    })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.id, lease.intentId));
  const expectedBarrier = corpusProjectionAppendPublishBarrier(
    { type: "unknown", appendStartedAt },
    CORPUS_INDEX_MANIFESTS.case_law_v5,
  );
  expect(intents).toEqual([
    {
      appendStartedAt,
      appendPublishBarrierAt: expectedBarrier,
      cleanupNotBefore: expectedBarrier,
    },
  ]);
});

test("expired append leases charge unknown attempts and block at the limit", async () => {
  const appendStartedAt = new Date("2026-08-25T12:00:00.000Z");
  const expiredAt = new Date(appendStartedAt.getTime() + LEASE_MS + 1);
  const lease = await reserveOneLease(appendStartedAt, LEASE_MS);
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: appendStartedAt,
    });
  });

  const recover = async (testNow: Date) =>
    await db.transaction(
      async (tx) =>
        await recoverExpiredCorpusProjectionIntentsTx(
          asTestRaw<Transaction>(tx),
          {
            family: "case_law",
            generation: "case_law_v5",
            limit: 1,
            testNow,
          },
        ),
    );
  await setDatabaseClock(expiredAt);
  expect(await recover(expiredAt)).toEqual([
    { intentId: lease.intentId, status: "append_started" },
  ]);
  const [firstRecovery] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(firstRecovery).toEqual({
    workStatus: "retry_scheduled",
    failureAttempts: 1,
    lastFailureKind: "append_unknown",
  });

  await clearDecisionIntents();
  const nextStartedAt = new Date(expiredAt.getTime() + 5 * 60_000);
  await db
    .update(corpusIndexProjectionStates)
    .set({ failureAttempts: 4, retryNotBefore: nextStartedAt })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  const nextLease = await reserveOneLease(nextStartedAt, LEASE_MS);
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: nextLease.intentId,
      leaseToken: nextLease.leaseToken,
      testNow: nextStartedAt,
    });
  });
  const nextExpiredAt = new Date(nextStartedAt.getTime() + LEASE_MS + 1);
  await setDatabaseClock(nextExpiredAt);
  expect(await recover(nextExpiredAt)).toEqual([
    { intentId: nextLease.intentId, status: "append_started" },
  ]);
  const [blocked] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(blocked).toEqual({
    workStatus: "blocked",
    failureAttempts: 5,
    retryNotBefore: null,
  });
});

test("an expired multi-revision append does not charge its members", async () => {
  const startedAt = new Date("2026-08-25T12:00:00.000Z");
  const expiredAt = new Date(startedAt.getTime() + LEASE_MS + 1);
  const lease = await reserveOneLease(startedAt, LEASE_MS);
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendBatchTx(asTestRaw<Transaction>(tx), {
      leases: [lease],
      testNow: startedAt,
    });
    // The request-size provenance is supplied directly; the executor suite
    // constructs a real multi-revision request.
    await tx
      .update(corpusIndexProjectionIntents)
      .set({ appendRequestRevisionCount: 2 })
      .where(eq(corpusIndexProjectionIntents.id, lease.intentId));
  });
  await setDatabaseClock(expiredAt);
  await db.transaction(
    async (tx) =>
      await recoverExpiredCorpusProjectionIntentsTx(
        asTestRaw<Transaction>(tx),
        {
          family: "case_law",
          generation: "case_law_v5",
          limit: 1,
          testNow: expiredAt,
        },
      ),
  );
  const [state] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      appendRequestCap: corpusIndexProjectionStates.appendRequestCap,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state).toEqual({
    workStatus: "retry_scheduled",
    failureAttempts: 0,
    appendRequestCap: 1,
    lastFailureKind: "append_unknown",
  });
});

test("unknown append failures block after five consecutive attempts", async () => {
  const attemptedAt = new Date("2026-08-25T12:00:00.000Z");
  await db
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: "retry_scheduled",
      retryNotBefore: attemptedAt,
      failureAttempts: 4,
      lastFailureKind: "append_unknown",
      lastFailureMessage: "previous unknown append failure",
    })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  const [lease] = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: attemptedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  if (lease === undefined) {
    panic("Expected projection lease");
  }
  const parked = await db.transaction(async (tx) => {
    await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
    });
    return await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
      errorMessage: "append response was lost",
      exit: { type: "unknown", rejection: "unknown", fault: "document" },
    });
  });
  expect(parked).toEqual({
    status: "blocked",
    entityId: DECISION_ID,
    kind: "append_unknown",
    attempts: 5,
  });
  const [state] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state).toEqual({
    workStatus: "blocked",
    retryNotBefore: null,
    failureAttempts: 5,
  });
});

test("alternating definite and unknown append failures share one attempt count", async () => {
  const outcomes = ["definite", "unknown", "definite"] as const;
  for (const [index, rejection] of outcomes.entries()) {
    const attemptedAt = new Date(
      Date.parse("2026-08-25T12:00:00.000Z") + index * 5 * 60_000,
    );
    const lease = await reserveOneLease(attemptedAt);
    await db.transaction(async (tx) => {
      await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
        intentId: lease.intentId,
        leaseToken: lease.leaseToken,
        testNow: attemptedAt,
      });
      await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
        intentId: lease.intentId,
        leaseToken: lease.leaseToken,
        testNow: attemptedAt,
        errorMessage: `${rejection} append failure`,
        exit: { type: "unknown", rejection, fault: "document" },
      });
    });
    if (index < outcomes.length - 1) {
      await clearDecisionIntents();
    }
  }

  const [state] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state).toEqual({
    workStatus: "blocked",
    failureAttempts: 3,
    lastFailureKind: "append_rejected",
  });
});

test("repeated unknown append outcomes block after the fifth actual attempt", async () => {
  for (let index = 0; index < 5; index += 1) {
    const attemptedAt = new Date(
      Date.parse("2026-08-25T12:00:00.000Z") + index * 5 * 60_000,
    );
    const lease = await reserveOneLease(attemptedAt);
    await db.transaction(async (tx) => {
      await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
        intentId: lease.intentId,
        leaseToken: lease.leaseToken,
        testNow: attemptedAt,
      });
      await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
        intentId: lease.intentId,
        leaseToken: lease.leaseToken,
        testNow: attemptedAt,
        errorMessage: "ingest outcome is unknown (including HTTP 404)",
        exit: { type: "unknown", rejection: "unknown", fault: "document" },
      });
    });
    if (index < 4) {
      await clearDecisionIntents();
    }
  }

  const [state] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state).toEqual({ workStatus: "blocked", failureAttempts: 5 });
});

test("definite append rejections block after two consecutive attempts", async () => {
  const attemptedAt = new Date("2026-08-25T12:00:00.000Z");
  await db
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: "retry_scheduled",
      retryNotBefore: attemptedAt,
      failureAttempts: 1,
      lastFailureKind: "append_rejected",
      lastFailureMessage: "previous definite append rejection",
    })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  const [lease] = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: attemptedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  if (lease === undefined) {
    panic("Expected projection lease");
  }
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
    });
    await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
      errorMessage: "append was rejected",
      exit: { type: "unknown", rejection: "definite", fault: "document" },
    });
  });
  const [state] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state).toEqual({
    workStatus: "blocked",
    retryNotBefore: null,
    failureAttempts: 2,
  });
});

test("transient engine failures preserve revision attempts", async () => {
  const attemptedAt = new Date("2026-08-25T12:00:00.000Z");
  const [lease] = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: attemptedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  if (lease === undefined) {
    panic("Expected projection lease");
  }
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
    });
    await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
      errorMessage: "temporary service failure",
      exit: { type: "unknown", rejection: "transient", fault: "document" },
    });
  });
  const [state] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state).toEqual({
    workStatus: "retry_scheduled",
    failureAttempts: 0,
    lastFailureKind: "append_transient",
  });

  await clearDecisionIntents();
  const beforeLimit = new Date(attemptedAt.getTime() + 5000);
  await db
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: "retry_scheduled",
      retryNotBefore: beforeLimit,
      failureAttempts: 9,
      lastFailureKind: "append_transient",
    })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  const nextLease = await reserveOneLease(beforeLimit);
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: nextLease.intentId,
      leaseToken: nextLease.leaseToken,
      testNow: beforeLimit,
    });
    await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: nextLease.intentId,
      leaseToken: nextLease.leaseToken,
      testNow: beforeLimit,
      errorMessage: "temporary service failure at the retry limit",
      exit: { type: "unknown", rejection: "transient", fault: "document" },
    });
  });
  const [retrying] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(retrying).toEqual({
    workStatus: "retry_scheduled",
    failureAttempts: 9,
  });
});

test("batch rejection keeps retries singleton until a single rejection blocks", async () => {
  const attemptedAt = new Date("2026-08-25T12:00:00.000Z");
  const lease = await reserveOneLease(attemptedAt);
  expect(lease.appendRequestCap).toBe(512);
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendBatchTx(asTestRaw<Transaction>(tx), {
      leases: [lease],
      testNow: attemptedAt,
    });
    // This store test supplies the physical request size directly; the
    // executor test covers the actual two-revision request.
    await tx
      .update(corpusIndexProjectionIntents)
      .set({ appendRequestRevisionCount: 2 })
      .where(eq(corpusIndexProjectionIntents.id, lease.intentId));
    await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
      errorMessage: "batch was rejected",
      exit: { type: "unknown", rejection: "definite", fault: "document" },
    });
  });
  const afterBatch = await db
    .select({
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(afterBatch).toEqual([
    { failureAttempts: 0, lastFailureKind: "append_rejected" },
  ]);

  // Model completed revision cleanup so the same desired revision can retry.
  await clearDecisionIntents();
  const singleLease = await reserveOneLease(
    new Date(attemptedAt.getTime() + 5000),
  );
  expect(singleLease.appendRequestCap).toBe(1);
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: singleLease.intentId,
      leaseToken: singleLease.leaseToken,
      testNow: new Date(attemptedAt.getTime() + 5000),
    });
    await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: singleLease.intentId,
      leaseToken: singleLease.leaseToken,
      testNow: new Date(attemptedAt.getTime() + 5000),
      errorMessage: "single append was rejected",
      exit: { type: "unknown", rejection: "definite", fault: "document" },
    });
  });
  const afterSingle = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(afterSingle).toEqual([
    { workStatus: "retry_scheduled", failureAttempts: 1 },
  ]);

  await clearDecisionIntents();
  const secondSingleAt = new Date(attemptedAt.getTime() + 10_000);
  const secondSingleLease = await reserveOneLease(secondSingleAt);
  expect(secondSingleLease.appendRequestCap).toBe(1);
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: secondSingleLease.intentId,
      leaseToken: secondSingleLease.leaseToken,
      testNow: secondSingleAt,
    });
    await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: secondSingleLease.intentId,
      leaseToken: secondSingleLease.leaseToken,
      testNow: secondSingleAt,
      errorMessage: "second single append was rejected",
      exit: { type: "unknown", rejection: "definite", fault: "document" },
    });
  });
  const [blocked] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(blocked).toEqual({
    workStatus: "blocked",
    failureAttempts: 2,
    lastFailureKind: "append_rejected",
  });
});

test("operator unpark resets one blocked revision after cleanup", async () => {
  await db
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: "blocked",
      appendRequestCap: 1,
      failureAttempts: 2,
      lastFailureKind: "append_rejected",
      lastFailureMessage: "rejected",
    })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  const info = spyOn(logger, "info");
  const unpark = async (reason: string) =>
    await db.transaction(
      async (tx) =>
        await unparkCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: "case_law_v5",
          entityId: DECISION_ID,
          reason,
        }),
    );
  try {
    const invalidReason = await unpark("  ").then(
      () => null,
      (error: unknown) => error,
    );
    expect(invalidReason).toMatchObject({
      message: "Corpus projection unpark reason must contain 1-256 characters",
    });
    expect(await unpark("reviewed and corrected source")).toBe("unparked");
    expect(await unpark("reviewed and corrected source")).toBe("not_blocked");
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith("corpus_projection.append_unparked", {
      family: "case_law",
      generation: "case_law_v5",
      entity: DECISION_ID,
      reason: "reviewed and corrected source",
    });
  } finally {
    info.mockRestore();
  }
  const [state] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      appendRequestCap: corpusIndexProjectionStates.appendRequestCap,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state).toEqual({
    workStatus: "eligible",
    appendRequestCap: 1,
    failureAttempts: 0,
    lastFailureKind: null,
  });
});

test("operator unpark waits while an intent remains outstanding", async () => {
  await db.insert(corpusIndexProjectionIntents).values({
    id: FIRST_INTENT_ID,
    family: "case_law",
    generation: "case_law_v5",
    entityId: DECISION_ID,
    epoch: 1n,
    fingerprint: FIRST_FINGERPRINT,
    indexId: INDEX_ID,
    status: "reserved",
    leaseToken: FIRST_LEASE_TOKEN,
    leaseExpiresAt: new Date(Date.now() + 60_000),
  });
  await db
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: "blocked",
      appendRequestCap: 1,
      failureAttempts: 2,
      lastFailureKind: "append_rejected",
      lastFailureMessage: "rejected",
    })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  const info = spyOn(logger, "info");
  try {
    const result = await db.transaction(
      async (tx) =>
        await unparkCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: "case_law_v5",
          entityId: DECISION_ID,
          reason: "cleanup has not settled",
        }),
    );
    expect(result).toBe("cleanup_pending");
    expect(info).not.toHaveBeenCalled();
  } finally {
    info.mockRestore();
  }
  const [state] = await db
    .select({
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state).toEqual({ workStatus: "blocked", failureAttempts: 2 });
});

test("a changed desired epoch is not blocked by an old append failure", async () => {
  const attemptedAt = new Date("2026-08-25T12:00:00.000Z");
  const [lease] = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: attemptedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  if (lease === undefined) {
    panic("Expected projection lease");
  }
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
    });
    await tx
      .update(corpusIndexProjectionStates)
      .set({ appendRequestCap: 1 })
      .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  });
  await db.transaction(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ court: "Changed desired epoch court" })
      .where(eq(caseLawDecisions.id, DECISION_ID));
    await advanceCorpusProjectionDesiredStateTx(asTestRaw<Transaction>(tx), {
      family: "case_law",
      entityId: DECISION_ID,
    });
  });
  await db.transaction(async (tx) => {
    await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
      errorMessage: "stale append response was lost",
      exit: { type: "unknown", rejection: "unknown", fault: "document" },
    });
  });
  const [state] = await db
    .select({
      desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
      workStatus: corpusIndexProjectionStates.workStatus,
      appendRequestCap: corpusIndexProjectionStates.appendRequestCap,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state).toEqual({
    desiredEpoch: 2n,
    workStatus: "eligible",
    appendRequestCap: 512,
    failureAttempts: 0,
    lastFailureKind: null,
  });
});

test("append abandonment locks projection state before its intent", async () => {
  const attemptedAt = new Date("2026-08-25T12:00:00.000Z");
  const [lease] = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: attemptedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  if (lease === undefined) {
    panic("Expected projection lease");
  }
  await db.transaction(async (tx) => {
    await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
    });
  });
  const statements: string[] = [];
  const loggedDb = drizzle({
    client,
    logger: {
      logQuery(query) {
        statements.push(query);
      },
    },
  });
  await loggedDb.transaction(async (tx) => {
    await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
      intentId: lease.intentId,
      leaseToken: lease.leaseToken,
      testNow: attemptedAt,
      errorMessage: "append response was lost",
      exit: { type: "unknown", rejection: "unknown", fault: "document" },
    });
  });
  const stateLock = statements.findIndex(
    (query) =>
      query.includes('from "corpus_index_projection_states"') &&
      query.includes("for update"),
  );
  const intentLock = statements.findIndex(
    (query) =>
      query.includes('from "corpus_index_projection_intents"') &&
      query.includes("for update"),
  );
  expect(stateLock).toBeGreaterThanOrEqual(0);
  expect(intentLock).toBeGreaterThan(stateLock);
});

test("applied census rejects an incomplete multi-document revision", async () => {
  const acceptedAt = new Date("2026-08-25T12:00:00.000Z");
  // The proof applies the revision at its publish barrier.
  const appliedAt = new Date(
    acceptedAt.getTime() +
      corpusIndexAppendPublishDelayMs(CORPUS_INDEX_MANIFESTS.case_law_v5),
  );
  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: 5 * 60_000,
        testNow: acceptedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  const lease = leases.at(0) ?? panic("Expected projection lease");
  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
          testNow: acceptedAt,
        }),
    ),
  ).toBe("started");
  expect(
    await db.transaction(
      async (tx) =>
        await acceptAndProveAppend(asTestRaw<Transaction>(tx), {
          lease,
          acceptedAt,
        }),
    ),
  ).toMatchObject({ status: "applied" });

  const runInTransaction = async <TResult>(
    operation: (tx: Transaction) => Promise<TResult>,
  ): Promise<TResult> =>
    await db.transaction(
      async (tx) => await operation(asTestRaw<Transaction>(tx)),
    );
  expect(
    await censusAppliedCorpusProjections({
      runInTransaction,
      client: {
        aggregate: async () =>
          Result.ok({
            projection_revisions: {
              buckets: [{ key: FIRST_INTENT_ID, doc_count: 2 }],
              doc_count_error_upper_bound: 0,
              sum_other_doc_count: 0,
            },
          }),
      },
      family: "case_law",
      generation: "case_law_v5",
      indexId: INDEX_ID,
      after: null,
      limit: 1,
    }),
  ).toEqual(
    Result.ok({
      expected: "present",
      inspected: 1,
      driftRevisions: [FIRST_INTENT_ID],
      nextCursor: DECISION_ID,
      complete: false,
    }),
  );
  await db
    .update(corpusIndexProjectionStates)
    .set({
      workStatus: "blocked",
      failureAttempts: 2,
      lastFailureKind: "payload_unavailable",
      lastFailureMessage: "fixture failure",
    })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(
    await db.transaction(
      async (tx) =>
        await repairAppliedCorpusProjectionDriftTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          revisions: [FIRST_INTENT_ID],
          testNow: appliedAt,
        }),
    ),
  ).toBe(1);
  const repairedState = await db
    .select({
      appliedRevision: corpusIndexProjectionStates.appliedRevision,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
      lastFailureMessage: corpusIndexProjectionStates.lastFailureMessage,
      retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
      workStatus: corpusIndexProjectionStates.workStatus,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  const repairedIntent = await db
    .select({ status: corpusIndexProjectionIntents.status })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.id, FIRST_INTENT_ID));
  // The drifted copy is no longer served: the entity is a first append again.
  expect(repairedState).toEqual([
    {
      appliedRevision: null,
      failureAttempts: 0,
      lastFailureKind: null,
      lastFailureMessage: null,
      retryNotBefore: null,
      workStatus: "repair_scheduled",
    },
  ]);
  expect(repairedIntent).toEqual([{ status: "cleanup_pending" }]);
  expect(
    await db.transaction(
      async (tx) =>
        await repairAppliedCorpusProjectionDriftTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          revisions: [FIRST_INTENT_ID],
          testNow: appliedAt,
        }),
    ),
  ).toBe(0);
});

test("one append request receives one post-lock database timestamp", async () => {
  await db.insert(caseLawDecisions).values({
    id: ERASE_DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "2 A 2/2026",
    court: "Test court",
    country: "CZE",
    language: "cs",
    contentHash: "d".repeat(64),
    projectionEpoch: 1n,
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: "case_law_v5",
    entityId: ERASE_DECISION_ID,
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: SECOND_FINGERPRINT,
    desiredIndexId: INDEX_ID,
    updatedAt: INITIAL_RUNNABLE_AT,
  });
  const intentIds = [FIRST_INTENT_ID, SECOND_INTENT_ID] as const;
  const leaseTokens = [FIRST_LEASE_TOKEN, SECOND_LEASE_TOKEN] as const;
  let intentIndex = 0;
  let tokenIndex = 0;
  const reservedAt = new Date("2026-08-25T12:00:00.000Z");
  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 2,
        leaseMs: LEASE_MS,
        testNow: reservedAt,
        newIntentId: () =>
          intentIds.at(intentIndex++) ?? panic("Lost test intent id"),
        newLeaseToken: () =>
          leaseTokens.at(tokenIndex++) ?? panic("Lost test lease token"),
      }),
  );
  const requestStartedAt = new Date("2026-08-25T12:00:10.000Z");
  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendBatchTx(asTestRaw<Transaction>(tx), {
          leases,
          testNow: requestStartedAt,
        }),
    ),
  ).toEqual(leases.map(({ intentId }) => ({ intentId, status: "started" })));
  expect(
    await db
      .select({ appendStartedAt: corpusIndexProjectionIntents.appendStartedAt })
      .from(corpusIndexProjectionIntents)
      .orderBy(corpusIndexProjectionIntents.id),
  ).toEqual([
    { appendStartedAt: requestStartedAt },
    { appendStartedAt: requestStartedAt },
  ]);
});

const reserveOneLease = async (reservedAt: Date, leaseMs = LEASE_MS) => {
  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs,
        testNow: reservedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  return leases.at(0) ?? panic("Expected one reserved projection lease");
};

const readCancelReason = async () =>
  await db
    .select({ lastError: corpusIndexProjectionIntents.lastError })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.id, FIRST_INTENT_ID));

test("an append start past the lease deadline records the expiry, not drift", async () => {
  const lease = await reserveOneLease(new Date("2026-08-25T12:00:00.000Z"));

  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendBatchTx(asTestRaw<Transaction>(tx), {
          leases: [lease],
          testNow: new Date(
            Date.parse("2026-08-25T12:00:00.000Z") + LEASE_MS + 1,
          ),
        }),
    ),
  ).toEqual([{ intentId: lease.intentId, status: "stale_cancelled" }]);
  // The desired state never moved, so naming it here would send the next
  // diagnosis after epoch churn that did not happen.
  expect(await readCancelReason()).toEqual([
    { lastError: CORPUS_INDEX_APPEND_CANCEL_REASON.leaseExpired },
  ]);
  // The run took the work and never started it: the state waits the
  // hand-back backoff instead of being reserved again at once.
  expect(await decisionState()).toMatchObject({
    workStatus: "retry_scheduled",
    retryNotBefore: new Date(
      Date.parse("2026-08-25T12:00:00.000Z") +
        LEASE_MS +
        1 +
        CORPUS_PROJECTION_HAND_BACK_BACKOFF_BASE_MS,
    ),
    noProgressAttempts: 1,
    lastFailureKind: "handed_back",
  });
});

test("an append start under a moved desired state records the drift", async () => {
  const lease = await reserveOneLease(new Date("2026-08-25T12:00:00.000Z"));
  await db.transaction(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ court: "Moved desired state court" })
      .where(eq(caseLawDecisions.id, DECISION_ID));
    return await advanceCorpusProjectionDesiredStateTx(
      asTestRaw<Transaction>(tx),
      { family: "case_law", entityId: DECISION_ID },
    );
  });

  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendBatchTx(asTestRaw<Transaction>(tx), {
          leases: [lease],
          testNow: new Date("2026-08-25T12:00:10.000Z"),
        }),
    ),
  ).toEqual([{ intentId: lease.intentId, status: "stale_cancelled" }]);
  expect(await readCancelReason()).toEqual([
    { lastError: CORPUS_INDEX_APPEND_CANCEL_REASON.desiredStateChanged },
  ]);
  // The state moved on to new work: nothing to back off.
  expect(await decisionState()).toMatchObject({
    workStatus: "eligible",
    noProgressAttempts: 0,
  });
});

test("a single append start past the lease deadline records the expiry", async () => {
  const lease = await reserveOneLease(new Date("2026-08-25T12:00:00.000Z"));

  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
          testNow: new Date(
            Date.parse("2026-08-25T12:00:00.000Z") + LEASE_MS + 1,
          ),
        }),
    ),
  ).toBe("stale_cancelled");
  expect(await readCancelReason()).toEqual([
    { lastError: CORPUS_INDEX_APPEND_CANCEL_REASON.leaseExpired },
  ]);
  expect(await decisionState()).toMatchObject({
    workStatus: "retry_scheduled",
    retryNotBefore: new Date(
      Date.parse("2026-08-25T12:00:00.000Z") +
        LEASE_MS +
        1 +
        CORPUS_PROJECTION_HAND_BACK_BACKOFF_BASE_MS,
    ),
    noProgressAttempts: 1,
    lastFailureKind: "handed_back",
  });
});

test("a rejected append start reads one clock, so a later expiry cannot take the blame", async () => {
  const lease = await reserveOneLease(new Date("2026-08-25T12:00:00.000Z"));
  await db.transaction(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ court: "Raced desired state court" })
      .where(eq(caseLawDecisions.id, DECISION_ID));
    return await advanceCorpusProjectionDesiredStateTx(
      asTestRaw<Transaction>(tx),
      { family: "case_law", entityId: DECISION_ID },
    );
  });
  // The start attempt is rejected while the lease is still live; the lease
  // then lapses before the cancellation runs. Reading the clock twice would
  // report the expiry and lose the desired-state change that actually
  // rejected it.
  const rejectedAt = new Date("2026-08-25T12:00:10.000Z");
  await setAdvancingDatabaseClock(
    rejectedAt,
    new Date("2026-08-25T12:02:00.000Z"),
  );

  expect(
    await withDatabaseClock(
      async (tx) =>
        await startCorpusProjectionAppendTx(tx, {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
        }),
    ),
  ).toBe("stale_cancelled");
  expect(
    await db
      .select({
        lastError: corpusIndexProjectionIntents.lastError,
        cancelledAt: corpusIndexProjectionIntents.cancelledAt,
      })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.id, FIRST_INTENT_ID)),
  ).toEqual([
    {
      lastError: CORPUS_INDEX_APPEND_CANCEL_REASON.desiredStateChanged,
      cancelledAt: rejectedAt,
    },
  ]);
});

test("production transitions preserve PostgreSQL clock ordering under process skew", async () => {
  const databaseNow = new Date("2031-02-03T04:05:06.000Z");
  const processNow = Date.now();
  expect(databaseNow.getTime()).toBeGreaterThan(processNow);
  await setDatabaseClock(databaseNow);
  const reservation = await withDatabaseClock(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(tx, {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  const lease = reservation.at(0) ?? panic("Expected projection reservation");
  expect(lease.leaseExpiresAt).toEqual(
    new Date(databaseNow.getTime() + LEASE_MS),
  );
  expect(
    await withDatabaseClock(
      async (tx) =>
        await startCorpusProjectionAppendTx(tx, {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
        }),
    ),
  ).toBe("started");
  expect(
    await withDatabaseClock(async (tx) => await acceptAppend(tx, { lease })),
  ).toMatchObject({ status: "accepted" });
  // The barrier counts from the PostgreSQL acceptance instant, and the proof
  // reads the same clock: the process clock, years behind, would never apply.
  const publishedAt = new Date(
    databaseNow.getTime() +
      corpusIndexAppendPublishDelayMs(CORPUS_INDEX_MANIFESTS.case_law_v5),
  );
  expect(
    await withDatabaseClock(
      async (tx) => await storedPublishBarrier(tx, FIRST_INTENT_ID),
    ),
  ).toEqual(publishedAt);
  expect(
    await withDatabaseClock(async (tx) => await proveAppend(tx, { lease })),
  ).toMatchObject({ status: "awaiting_publication" });
  await setDatabaseClock(publishedAt);
  expect(
    await withDatabaseClock(async (tx) => await proveAppend(tx, { lease })),
  ).toMatchObject({ status: "applied" });

  // Drift repair is the transition that retires a served revision now.
  expect(
    await withDatabaseClock(
      async (tx) =>
        await repairAppliedCorpusProjectionDriftTx(tx, {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          revisions: [FIRST_INTENT_ID],
        }),
    ),
  ).toBe(1);
  expect(
    await db.transaction(async (tx) => {
      await tx
        .update(caseLawDecisions)
        .set({ court: "Repeated mutation court" })
        .where(eq(caseLawDecisions.id, DECISION_ID));
      return await advanceCorpusProjectionDesiredStateTx(
        asTestRaw<Transaction>(tx),
        { family: "case_law", entityId: DECISION_ID },
      );
    }),
  ).toEqual({ epoch: 2n, generationCount: 1 });
  // Cleanup deletes by query, so it starts only once the engine has
  // certainly published what it is deleting.
  const cleanupNow = new Date(publishedAt.getTime() + 1000);
  await setDatabaseClock(cleanupNow);
  const cleanup = await withDatabaseClock(
    async (tx) =>
      (
        await claimCorpusProjectionCleanupTx(tx, {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 1,
          leaseMs: 60_000,
          newLeaseToken: () => CLEANUP_LEASE_TOKEN,
        })
      ).leases,
  );
  expect(cleanup.map(({ intentId }) => intentId)).toEqual([FIRST_INTENT_ID]);
  expect(
    await db.transaction(async (tx) => {
      await tx
        .update(caseLawDecisions)
        .set({ caseNumber: "1 A 2/2026" })
        .where(eq(caseLawDecisions.id, DECISION_ID));
      return await advanceCorpusProjectionDesiredStateTx(
        asTestRaw<Transaction>(tx),
        { family: "case_law", entityId: DECISION_ID },
      );
    }),
  ).toEqual({ epoch: 3n, generationCount: 1 });
  expect(
    await withDatabaseClock(
      async (tx) =>
        await recordCorpusProjectionDeleteTx(tx, {
          intentIds: [FIRST_INTENT_ID],
          indexId: INDEX_ID,
          leaseToken: CLEANUP_LEASE_TOKEN,
          deleteOpstamp: 60,
          deleteTaskCreatedAt: DELETE_TASK_CREATED_AT,
        }),
    ),
  ).toBe(1);
  const firstSettlement = await withDatabaseClock(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(tx, {
        family: "case_law",
        generation: "case_law_v5",
        indexId: INDEX_ID,
        limit: 1,
        taskLimit: 1,
        leaseMs: 60_000,
        newLeaseToken: () => SECOND_LEASE_TOKEN,
      }),
  );
  const firstSettlementLease = firstSettlement.at(0);
  if (firstSettlementLease === undefined) {
    panic("Expected first settlement lease");
  }
  expect(
    await withDatabaseClock(
      async (tx) =>
        await releaseCorpusProjectionCleanupSettlementTx(tx, {
          lease: firstSettlementLease,
        }),
    ),
  ).toBe(1);
  const settlement = await withDatabaseClock(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(tx, {
        family: "case_law",
        generation: "case_law_v5",
        indexId: INDEX_ID,
        limit: 1,
        taskLimit: 1,
        leaseMs: 60_000,
        newLeaseToken: () => REOPEN_CLEANUP_LEASE_TOKEN,
      }),
  );
  const settlementLease = settlement.at(0);
  if (settlementLease === undefined) {
    panic("Expected settlement lease");
  }
  const verified = await verifyOneSettlement(
    settledProjectionClient,
    settlementLease,
  );
  if (verified.isErr()) {
    panic("Expected successful settlement verification");
  }
  if (verified.value.status !== "verified") {
    panic("Expected verified settlement proof");
  }
  const proof = verified.value.proof;
  expect(
    await withDatabaseClock(
      async (tx) =>
        await settleCorpusProjectionCleanupTx(tx, {
          proof,
        }),
    ),
  ).toBe(1);
  expect(
    await withDatabaseClock(
      async (tx) =>
        await reopenCorpusProjectionCleanupTx(tx, {
          intentIds: [FIRST_INTENT_ID],
          indexId: INDEX_ID,
          errorMessage: "census found the revision after settlement",
        }),
    ),
  ).toBe(1);
  expect(
    await withDatabaseClock(
      async (tx) =>
        (
          await claimCorpusProjectionCleanupTx(tx, {
            family: "case_law",
            generation: "case_law_v5",
            indexId: INDEX_ID,
            limit: 1,
            leaseMs: 60_000,
            newLeaseToken: () => ERASE_CLEANUP_TOKEN,
          })
        ).leases,
    ),
  ).toHaveLength(1);

  const recoveryNow = new Date(cleanupNow.getTime() + 2 * 60_000);
  await setDatabaseClock(recoveryNow);
  expect(
    await withDatabaseClock(
      async (tx) =>
        await recoverExpiredCorpusProjectionIntentsTx(tx, {
          family: "case_law",
          generation: "case_law_v5",
          limit: 1,
        }),
    ),
  ).toEqual([{ intentId: FIRST_INTENT_ID, status: "cleanup_started" }]);

  const rows = await db
    .select({
      status: corpusIndexProjectionIntents.status,
      appendStartedAt: corpusIndexProjectionIntents.appendStartedAt,
      appendCommittedAt: corpusIndexProjectionIntents.appendCommittedAt,
      appliedAt: corpusIndexProjectionIntents.appliedAt,
      appendPublishBarrierAt:
        corpusIndexProjectionIntents.appendPublishBarrierAt,
      cleanupNotBefore: corpusIndexProjectionIntents.cleanupNotBefore,
      cleanupStartedAt: corpusIndexProjectionIntents.cleanupStartedAt,
      settledAt: corpusIndexProjectionIntents.settledAt,
      updatedAt: corpusIndexProjectionIntents.updatedAt,
    })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.id, FIRST_INTENT_ID));
  expect(rows).toEqual([
    {
      status: "cleanup_pending",
      appendStartedAt: databaseNow,
      appendCommittedAt: databaseNow,
      appliedAt: publishedAt,
      appendPublishBarrierAt: publishedAt,
      // A recovered revision is due again from the recovery, by the same clock.
      cleanupNotBefore: recoveryNow,
      cleanupStartedAt: null,
      settledAt: null,
      updatedAt: recoveryNow,
    },
  ]);
  const state = await db
    .select({ appliedAt: corpusIndexProjectionStates.appliedAt })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  expect(state).toEqual([{ appliedAt: null }]);
});

test("a settled same-epoch attempt reopens after its retry is applied", async () => {
  const appendStartedAt = new Date(Date.now() - 10 * 60_000);
  const first = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        testNow: appendStartedAt,
        newIntentId: () => FIRST_INTENT_ID,
        newLeaseToken: () => FIRST_LEASE_TOKEN,
      }),
  );
  const firstLease = first.at(0) ?? panic("Expected first projection lease");
  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          intentId: firstLease.intentId,
          leaseToken: firstLease.leaseToken,
          testNow: appendStartedAt,
        }),
    ),
  ).toBe("started");
  expect(
    await db.transaction(
      async (tx) =>
        await abandonCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          intentId: firstLease.intentId,
          leaseToken: firstLease.leaseToken,
          testNow: appendStartedAt,
          errorMessage: "append response was lost",
          exit: { type: "unknown", rejection: "unknown", fault: "document" },
        }),
    ),
  ).toEqual({ status: "cleanup_pending" });
  const firstCleanup = await db.transaction(
    async (tx) =>
      (
        await claimCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 1,
          leaseMs: 60_000,
          newLeaseToken: () => CLEANUP_LEASE_TOKEN,
        })
      ).leases,
  );
  expect(firstCleanup.map(({ intentId }) => intentId)).toEqual([
    FIRST_INTENT_ID,
  ]);
  await db.transaction(
    async (tx) =>
      await recordCorpusProjectionDeleteTx(asTestRaw<Transaction>(tx), {
        intentIds: [FIRST_INTENT_ID],
        indexId: INDEX_ID,
        leaseToken: CLEANUP_LEASE_TOKEN,
        deleteOpstamp: 50,
        deleteTaskCreatedAt: DELETE_TASK_CREATED_AT,
      }),
  );
  const firstProof = await verifySettlement({
    intentIds: [FIRST_INTENT_ID],
    deleteOpstamp: 50,
  });
  await db.transaction(
    async (tx) =>
      await settleCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
        proof: firstProof,
      }),
  );

  const retry = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        leaseMs: LEASE_MS,
        newIntentId: () => SECOND_INTENT_ID,
        newLeaseToken: () => SECOND_LEASE_TOKEN,
      }),
  );
  const retryLease = retry.at(0) ?? panic("Expected retry projection lease");
  expect(retryLease.epoch).toBe(firstLease.epoch);
  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          intentId: retryLease.intentId,
          leaseToken: retryLease.leaseToken,
        }),
    ),
  ).toBe("started");
  expect(
    await db.transaction(
      async (tx) =>
        await acceptAndProveAppend(asTestRaw<Transaction>(tx), {
          lease: retryLease,
        }),
    ),
  ).toMatchObject({ status: "applied" });

  expect(
    await db.transaction(
      async (tx) =>
        await reopenCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          intentIds: [FIRST_INTENT_ID],
          indexId: INDEX_ID,
          errorMessage: "census found the old same-epoch attempt",
        }),
    ),
  ).toBe(1);
  const attempts = await db
    .select({
      id: corpusIndexProjectionIntents.id,
      epoch: corpusIndexProjectionIntents.epoch,
      status: corpusIndexProjectionIntents.status,
    })
    .from(corpusIndexProjectionIntents)
    .orderBy(corpusIndexProjectionIntents.id);
  expect(attempts).toEqual([
    { id: FIRST_INTENT_ID, epoch: 1n, status: "cleanup_pending" },
    { id: SECOND_INTENT_ID, epoch: 1n, status: "applied" },
  ]);
});

test("erasure fences an unknown append and applies only after cleanup settlement", async () => {
  await db.insert(caseLawDecisions).values({
    id: ERASE_DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "1 A 2/2026",
    court: "Test court",
    country: "CZE",
    language: "cs",
    contentHash: "d".repeat(64),
    projectionEpoch: 1n,
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: "case_law_v5",
    entityId: ERASE_DECISION_ID,
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: FIRST_FINGERPRINT,
    desiredIndexId: INDEX_ID,
    updatedAt: INITIAL_RUNNABLE_AT,
  });
  const startedAt = new Date(Date.now() - 10 * 60_000);
  const intentIds = [FIRST_INTENT_ID, ERASE_INTENT_ID][Symbol.iterator]();
  const leaseTokens = [FIRST_LEASE_TOKEN, ERASE_LEASE_TOKEN][Symbol.iterator]();
  const leases = await db.transaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 10,
        leaseMs: LEASE_MS,
        testNow: startedAt,
        newIntentId: () =>
          intentIds.next().value ?? panic("Unexpected projection candidate"),
        newLeaseToken: () =>
          leaseTokens.next().value ?? panic("Unexpected projection candidate"),
      }),
  );
  const lease =
    leases.find(({ entityId }) => entityId === ERASE_DECISION_ID) ??
    panic("Expected erasure projection lease");
  expect(lease.leaseExpiresAt).toEqual(
    new Date(startedAt.getTime() + LEASE_MS),
  );
  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
          testNow: startedAt,
        }),
    ),
  ).toBe("started");

  await db.transaction(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ projectionEpoch: 2n })
      .where(eq(caseLawDecisions.id, ERASE_DECISION_ID));
    await tx
      .update(corpusIndexProjectionStates)
      .set({
        desiredAction: "erase",
        desiredEpoch: 2n,
        desiredFingerprint: null,
        desiredIndexId: null,
      })
      .where(eq(corpusIndexProjectionStates.entityId, ERASE_DECISION_ID));
  });

  const erasureNow = new Date("2032-03-04T05:06:07.000Z");
  await setDatabaseClock(erasureNow);
  const fenced = await withDatabaseClock(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(tx, {
        family: "case_law",
        generation: "case_law_v5",
        limit: 10,
      }),
  );
  expect(fenced).toMatchObject({
    scheduledRevisions: [lease.intentId],
    appliedEntityIds: [],
  });
  expect(
    await withDatabaseClock(
      async (tx) =>
        await advanceCorpusProjectionErasuresTx(tx, {
          family: "case_law",
          generation: "case_law_v5",
          limit: 10,
        }),
    ),
  ).toMatchObject({
    claimedCount: 1,
    cancelledRevisions: [],
    scheduledRevisions: [],
    appliedEntityIds: [],
  });
  const fencedIntent = await db
    .select({ updatedAt: corpusIndexProjectionIntents.updatedAt })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.id, lease.intentId));
  expect(fencedIntent).toEqual([{ updatedAt: erasureNow }]);

  const cleanup = await db.transaction(
    async (tx) =>
      (
        await claimCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 10,
          leaseMs: 60_000,
          newLeaseToken: () => ERASE_CLEANUP_TOKEN,
        })
      ).leases,
  );
  expect(cleanup.map(({ intentId }) => intentId)).toContain(lease.intentId);
  expect(
    await db.transaction(
      async (tx) =>
        await recordCorpusProjectionDeleteTx(asTestRaw<Transaction>(tx), {
          intentIds: [lease.intentId],
          indexId: INDEX_ID,
          leaseToken: ERASE_CLEANUP_TOKEN,
          deleteOpstamp: 43,
          deleteTaskCreatedAt: DELETE_TASK_CREATED_AT,
        }),
    ),
  ).toBe(1);
  const erasureSettlementProof = await verifySettlement({
    intentIds: [lease.intentId],
    deleteOpstamp: 43,
  });
  expect(
    await db.transaction(
      async (tx) =>
        await settleCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          proof: erasureSettlementProof,
        }),
    ),
  ).toBe(1);

  const applied = await withDatabaseClock(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(tx, {
        family: "case_law",
        generation: "case_law_v5",
        limit: 10,
      }),
  );
  expect(applied.appliedEntityIds).toEqual([ERASE_DECISION_ID]);
  const state = await db
    .select({
      action: corpusIndexProjectionStates.appliedAction,
      epoch: corpusIndexProjectionStates.appliedEpoch,
      revision: corpusIndexProjectionStates.appliedRevision,
      appliedAt: corpusIndexProjectionStates.appliedAt,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, ERASE_DECISION_ID));
  expect(state).toEqual([
    { action: "erase", epoch: 2n, revision: null, appliedAt: erasureNow },
  ]);

  await db.transaction(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ projectionEpoch: 3n })
      .where(eq(caseLawDecisions.id, ERASE_DECISION_ID));
    await tx
      .update(corpusIndexProjectionStates)
      .set({
        desiredAction: "upsert",
        desiredEpoch: 3n,
        desiredFingerprint: SECOND_FINGERPRINT,
        desiredIndexId: INDEX_ID,
      })
      .where(eq(corpusIndexProjectionStates.entityId, ERASE_DECISION_ID));
  });

  expect(
    await db.transaction(
      async (tx) =>
        await reopenCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          intentIds: [lease.intentId],
          indexId: INDEX_ID,
          errorMessage: "orphan census rediscovered an erased revision",
        }),
    ),
  ).toBe(1);
  const reopenedState = await db
    .select({
      action: corpusIndexProjectionStates.appliedAction,
      epoch: corpusIndexProjectionStates.appliedEpoch,
      appliedAt: corpusIndexProjectionStates.appliedAt,
    })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, ERASE_DECISION_ID));
  expect(reopenedState).toEqual([
    { action: null, epoch: null, appliedAt: null },
  ]);
});

test("cleanup-owned erasure work rotates behind a bounded queue window", async () => {
  const blockedAt = new Date(Date.now() - 2 * 60_000);
  const readyAt = new Date(Date.now() - 60_000);
  const rotatedAt = new Date();
  await db.insert(caseLawDecisions).values([
    {
      id: ERASE_DECISION_ID,
      sourceId: SOURCE_ID,
      caseNumber: "1 A 3/2026",
      court: "Test court",
      country: "CZE",
      language: "cs",
      contentHash: "e".repeat(64),
      projectionEpoch: 1n,
    },
    {
      id: ERASE_READY_DECISION_ID,
      sourceId: SOURCE_ID,
      caseNumber: "1 A 4/2026",
      court: "Test court",
      country: "CZE",
      language: "cs",
      contentHash: "f".repeat(64),
      projectionEpoch: 1n,
    },
  ]);
  await db.insert(corpusIndexProjectionStates).values([
    {
      family: "case_law",
      generation: "case_law_v5",
      entityId: ERASE_DECISION_ID,
      desiredAction: "erase",
      desiredEpoch: 1n,
      updatedAt: blockedAt,
    },
    {
      family: "case_law",
      generation: "case_law_v5",
      entityId: ERASE_READY_DECISION_ID,
      desiredAction: "erase",
      desiredEpoch: 1n,
      updatedAt: readyAt,
    },
  ]);
  const cleanupIds = Array.from(
    { length: CORPUS_PROJECTION_ERASURE_MAX_REVISIONS },
    (_, index) =>
      toSafeId<"corpusIndexProjectionIntent">(
        `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      ),
  );
  const appendStartedAt = new Date(Date.now() - 60_000);
  await db.execute(
    sql`ALTER TABLE corpus_index_projection_intents DISABLE TRIGGER corpus_index_projection_intents_insert_guard`,
  );
  await db.insert(corpusIndexProjectionIntents).values([
    ...cleanupIds.map(
      (id) =>
        ({
          id,
          family: "case_law",
          generation: "case_law_v5",
          entityId: ERASE_DECISION_ID,
          epoch: 1n,
          fingerprint: FIRST_FINGERPRINT,
          indexId: INDEX_ID,
          status: "cleanup_pending",
          appendStartedAt,
          appendPublishBarrierAt: appendStartedAt,
          cleanupNotBefore: appendStartedAt,
        }) satisfies typeof corpusIndexProjectionIntents.$inferInsert,
    ),
    {
      id: ERASE_INTENT_ID,
      family: "case_law",
      generation: "case_law_v5",
      entityId: ERASE_READY_DECISION_ID,
      epoch: 1n,
      fingerprint: FIRST_FINGERPRINT,
      indexId: INDEX_ID,
      status: "reserved",
      leaseToken: ERASE_LEASE_TOKEN,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    },
  ]);
  await db.execute(
    sql`ALTER TABLE corpus_index_projection_intents ENABLE TRIGGER corpus_index_projection_intents_insert_guard`,
  );

  const result = await db.transaction(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        testNow: rotatedAt,
      }),
  );
  expect(result).toMatchObject({
    claimedCount: 1,
    cancelledRevisions: [],
    scheduledRevisions: [],
    appliedEntityIds: [],
  });
  const nextResult = await db.transaction(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 1,
        testNow: rotatedAt,
      }),
  );
  expect(nextResult).toMatchObject({
    claimedCount: 1,
    cancelledRevisions: [ERASE_INTENT_ID],
    scheduledRevisions: [],
    appliedEntityIds: [ERASE_READY_DECISION_ID],
  });
  const actionable = await db
    .select({ status: corpusIndexProjectionIntents.status })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.id, ERASE_INTENT_ID));
  expect(actionable).toEqual([{ status: "cancelled" }]);
});

test("cleanup claim and settlement phases have bounded partial access paths", async () => {
  const indexes = await client.query<{ indexdef: string; indexname: string }>(`
    SELECT indexname, indexdef
    FROM pg_indexes
    WHERE indexname IN (
      'corpus_index_projection_intents_cleanup_claim_idx',
      'corpus_index_projection_intents_settlement_next_idx',
      'corpus_index_projection_intents_settlement_batch_idx'
    )
    ORDER BY indexname
  `);
  const definitions = new Map(
    indexes.rows.map(({ indexdef, indexname }) => [indexname, indexdef]),
  );
  expect(
    definitions.get("corpus_index_projection_intents_cleanup_claim_idx"),
  ).toContain(
    "(family, generation, index_id, status, cleanup_not_before, created_at)",
  );
  expect(
    definitions.get("corpus_index_projection_intents_cleanup_claim_idx"),
  ).toContain("WHERE (status = 'cleanup_pending'::text)");
  expect(
    definitions.get("corpus_index_projection_intents_settlement_next_idx"),
  ).toContain(
    "(family, generation, index_id, status, cleanup_started_at, created_at)",
  );
  expect(
    definitions.get("corpus_index_projection_intents_settlement_batch_idx"),
  ).toContain(
    "(family, generation, index_id, status, delete_opstamp, created_at)",
  );
  for (const indexName of [
    "corpus_index_projection_intents_settlement_next_idx",
    "corpus_index_projection_intents_settlement_batch_idx",
  ]) {
    const definition = definitions.get(indexName);
    expect(definition).toContain("WHERE (status = 'cleanup_committed'::text)");
  }
  expect(definitions.size).toBe(3);
});

const seedCommittedCleanupPair = async (): Promise<void> => {
  const cleanupAt = new Date("2026-08-25T00:00:00.000Z");
  await db.insert(caseLawDecisions).values({
    id: ERASE_DECISION_ID,
    sourceId: SOURCE_ID,
    caseNumber: "2 A 2/2026",
    court: "Test court",
    country: "CZE",
    language: "cs",
    contentHash: "d".repeat(64),
    projectionEpoch: 1n,
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "case_law",
    generation: "case_law_v5",
    entityId: ERASE_DECISION_ID,
    desiredAction: "upsert",
    desiredEpoch: 1n,
    desiredFingerprint: SECOND_FINGERPRINT,
    desiredIndexId: INDEX_ID,
    updatedAt: INITIAL_RUNNABLE_AT,
  });
  await db.execute(
    sql`ALTER TABLE corpus_index_projection_intents DISABLE TRIGGER corpus_index_projection_intents_insert_guard`,
  );
  await db.insert(corpusIndexProjectionIntents).values([
    {
      id: FIRST_INTENT_ID,
      family: "case_law",
      generation: "case_law_v5",
      entityId: DECISION_ID,
      epoch: 1n,
      fingerprint: FIRST_FINGERPRINT,
      indexId: INDEX_ID,
      status: "cleanup_pending",
      appendStartedAt: cleanupAt,
      appendPublishBarrierAt: cleanupAt,
      cleanupNotBefore: cleanupAt,
    },
    {
      id: SECOND_INTENT_ID,
      family: "case_law",
      generation: "case_law_v5",
      entityId: ERASE_DECISION_ID,
      epoch: 1n,
      fingerprint: SECOND_FINGERPRINT,
      indexId: INDEX_ID,
      status: "cleanup_pending",
      appendStartedAt: cleanupAt,
      appendPublishBarrierAt: cleanupAt,
      cleanupNotBefore: cleanupAt,
    },
  ]);
  await db.execute(
    sql`ALTER TABLE corpus_index_projection_intents ENABLE TRIGGER corpus_index_projection_intents_insert_guard`,
  );
  await db.transaction(
    async (tx) =>
      (
        await claimCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 10,
          leaseMs: 60_000,
          newLeaseToken: () => CLEANUP_LEASE_TOKEN,
        })
      ).leases,
  );
  // Two delete tasks, one per revision, as cleanup issues them: one task per
  // turn per index.
  await db.transaction(
    async (tx) =>
      await recordCorpusProjectionDeleteTx(asTestRaw<Transaction>(tx), {
        intentIds: [FIRST_INTENT_ID],
        indexId: INDEX_ID,
        leaseToken: CLEANUP_LEASE_TOKEN,
        deleteOpstamp: 42,
        deleteTaskCreatedAt: DELETE_TASK_CREATED_AT,
      }),
  );
  await db.transaction(
    async (tx) =>
      await recordCorpusProjectionDeleteTx(asTestRaw<Transaction>(tx), {
        intentIds: [SECOND_INTENT_ID],
        indexId: INDEX_ID,
        leaseToken: CLEANUP_LEASE_TOKEN,
        deleteOpstamp: 43,
        deleteTaskCreatedAt: LATER_DELETE_TASK_CREATED_AT,
      }),
  );
};

const leaseCommittedCleanupPair = async () => {
  await seedCommittedCleanupPair();
  const leases = await db.transaction(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(
        asTestRaw<Transaction>(tx),
        {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 10,
          taskLimit: 2,
          leaseMs: 60_000,
          newLeaseToken: () => ERASE_CLEANUP_TOKEN,
        },
      ),
  );
  expect(
    leases.map(({ intentIds, deleteOpstamp, deleteTaskCreatedAt }) => ({
      intentIds,
      deleteOpstamp,
      deleteTaskCreatedAt: deleteTaskCreatedAt.toString(),
    })),
  ).toEqual([
    {
      intentIds: [FIRST_INTENT_ID],
      deleteOpstamp: 42,
      deleteTaskCreatedAt: DELETE_TASK_CREATED_AT.toString(),
    },
    {
      intentIds: [SECOND_INTENT_ID],
      deleteOpstamp: 43,
      deleteTaskCreatedAt: LATER_DELETE_TASK_CREATED_AT.toString(),
    },
  ]);
  return leases;
};

// Reusing the first task's settlement for every lease must change the verdicts.
test.each([
  ["lagging", false],
  ["lagging", true],
  ["error", false],
  ["error", true],
] as const)(
  "batch settlement retains task ownership with %s later and reversed=%s",
  async (laterOutcome, reversed) => {
    const claimed = await leaseCommittedCleanupPair();
    const leases = reversed ? claimed.toReversed() : claimed;
    const failure = new CorpusIndexError({
      message: "fixture settlement unavailable",
    });
    const searched: string[] = [];
    let listingReads = 0;
    const settlementClient = {
      readDeleteSettlements: async ({ indexId, tasks }) => {
        listingReads += 1;
        expect(indexId).toBe(INDEX_ID);
        expect(tasks).toEqual(
          leases.map(({ deleteOpstamp, deleteTaskCreatedAt }) => ({
            requiredOpstamp: deleteOpstamp,
            deleteCreatedAt: deleteTaskCreatedAt,
          })),
        );
        return Result.ok(
          tasks.map(({ requiredOpstamp }) => {
            if (requiredOpstamp === 43 && laterOutcome === "error") {
              return Result.err(failure);
            }
            const lagging = requiredOpstamp === 43;
            return Result.ok({
              requiredOpstamp,
              provingSplits: 1,
              excludedSplits: 0,
              laggingSplits: lagging ? 1 : 0,
              minAppliedOpstamp: lagging
                ? requiredOpstamp - 1
                : requiredOpstamp,
              settled: !lagging,
              laggingProvingSplits: lagging
                ? [
                    {
                      splitId: "fixture-lagging",
                      state: "Published" as const,
                      appliedOpstamp: requiredOpstamp - 1,
                      publishedAt: DELETE_TASK_CREATED_AT,
                      maturity: { type: "mature" as const },
                    },
                  ]
                : [],
              laggingExcludedSplits: [],
            });
          }),
        );
      },
      search: async ({ indexId, query, maxHits }) => {
        expect(indexId).toBe(INDEX_ID);
        expect(maxHits).toBe(0);
        searched.push(query);
        return Result.ok({ numHits: 0, hits: [], snippets: [] });
      },
    } satisfies SettlementTestClient;
    const verdicts = await CorpusProjectionCleanupSettlementProof.verifyAll({
      client: settlementClient,
      indexId: INDEX_ID,
      leases,
      testNow: Temporal.Instant.from("2026-09-01T00:00:00Z"),
    });

    expect(listingReads).toBe(1);
    expect(verdicts.map(({ lease }) => lease)).toEqual(leases);
    expect(
      verdicts.map(({ result }) =>
        result.isErr() ? "error" : result.value.status,
      ),
    ).toEqual(
      leases.map(({ deleteOpstamp }) => {
        if (deleteOpstamp === 42) {
          return "verified";
        }
        return laterOutcome === "error" ? "error" : "pending";
      }),
    );
    expect(searched).toEqual([
      corpusProjectionRevisionsQuery([FIRST_INTENT_ID]),
    ]);
    for (const { lease, result } of verdicts) {
      if (lease.deleteOpstamp === 43) {
        if (laterOutcome === "error") {
          expect(result.isErr()).toBe(true);
          if (result.isErr()) {
            expect(result.error).toBe(failure);
          }
          continue;
        }
        if (result.isErr()) {
          panic("Expected a pending lagging task", result.error);
        }
        expect(result.value).toMatchObject({
          status: "pending",
          reason: "delete_lagging",
          settlement: { requiredOpstamp: 43 },
          remainingRevisionCount: null,
        });
        continue;
      }
      if (result.isErr() || result.value.status !== "verified") {
        panic("Expected the first task's own settlement proof");
      }
      expect(result.value.proof).toMatchObject({
        indexId: INDEX_ID,
        intentIds: [FIRST_INTENT_ID],
        deleteOpstamp: 42,
        leaseToken: lease.leaseToken,
      });
    }
    const verified = verdicts.find(
      ({ lease }) => lease.deleteOpstamp === 42,
    )?.result;
    if (
      verified === undefined ||
      verified.isErr() ||
      verified.value.status !== "verified"
    ) {
      panic("Expected the first task's own settlement proof");
    }
    const proof = verified.value.proof;
    expect(
      await db.transaction(
        async (tx) =>
          await settleCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
            proof,
          }),
      ),
    ).toBe(1);
    expect(
      await db
        .select({
          id: corpusIndexProjectionIntents.id,
          status: corpusIndexProjectionIntents.status,
        })
        .from(corpusIndexProjectionIntents)
        .orderBy(corpusIndexProjectionIntents.id)
        .limit(2),
    ).toEqual([
      { id: FIRST_INTENT_ID, status: "settled" },
      { id: SECOND_INTENT_ID, status: "cleanup_committed" },
    ]);
  },
);

// Counting another lease's revisions must not clear a surviving task.
test.each([false, true])(
  "batch settlement counts each lease's revisions with reversed=%s",
  async (reversed) => {
    const claimed = await leaseCommittedCleanupPair();
    const leases = reversed ? claimed.toReversed() : claimed;
    const firstQuery = corpusProjectionRevisionsQuery([FIRST_INTENT_ID]);
    const secondQuery = corpusProjectionRevisionsQuery([SECOND_INTENT_ID]);
    expect(firstQuery).not.toBe(secondQuery);
    const searched: string[] = [];
    const settlementClient = {
      readDeleteSettlements: settledProjectionClient.readDeleteSettlements,
      search: async ({ indexId, query, maxHits }) => {
        expect(indexId).toBe(INDEX_ID);
        expect(maxHits).toBe(0);
        searched.push(query);
        if (query !== firstQuery && query !== secondQuery) {
          panic("Exact count queried revisions outside the fixture leases");
        }
        return Result.ok({
          numHits: query === secondQuery ? 3 : 0,
          hits: [],
          snippets: [],
        });
      },
    } satisfies SettlementTestClient;
    const verdicts = await CorpusProjectionCleanupSettlementProof.verifyAll({
      client: settlementClient,
      indexId: INDEX_ID,
      leases,
      testNow: Temporal.Instant.from("2026-09-01T00:00:00Z"),
    });

    expect(verdicts.map(({ lease }) => lease)).toEqual(leases);
    expect(searched).toEqual(
      leases.map(({ intentIds }) => corpusProjectionRevisionsQuery(intentIds)),
    );
    for (const { lease, result } of verdicts) {
      if (result.isErr()) {
        panic("Expected a per-lease settlement verdict", result.error);
      }
      if (lease.deleteOpstamp === 43) {
        expect(result.value).toMatchObject({
          status: "pending",
          reason: "survivor",
          remainingRevisionCount: 3,
          settlement: { requiredOpstamp: 43 },
          reissue: {
            indexId: INDEX_ID,
            intentIds: [SECOND_INTENT_ID],
            deleteOpstamp: 43,
            leaseToken: lease.leaseToken,
            remainingRevisionCount: 3,
          },
        });
        continue;
      }
      if (result.value.status !== "verified") {
        panic("Expected the zero-count task to verify");
      }
      const proof = result.value.proof;
      expect(proof).toMatchObject({
        intentIds: [FIRST_INTENT_ID],
        deleteOpstamp: 42,
        leaseToken: lease.leaseToken,
      });
    }
    const verified = verdicts.find(
      ({ lease }) => lease.deleteOpstamp === 42,
    )?.result;
    if (
      verified === undefined ||
      verified.isErr() ||
      verified.value.status !== "verified"
    ) {
      panic("Expected the zero-count task to verify");
    }
    const proof = verified.value.proof;
    expect(
      await db.transaction(
        async (tx) =>
          await settleCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
            proof,
          }),
      ),
    ).toBe(1);
    expect(
      await db
        .select({
          id: corpusIndexProjectionIntents.id,
          status: corpusIndexProjectionIntents.status,
        })
        .from(corpusIndexProjectionIntents)
        .orderBy(corpusIndexProjectionIntents.id)
        .limit(2),
    ).toEqual([
      { id: FIRST_INTENT_ID, status: "settled" },
      { id: SECOND_INTENT_ID, status: "cleanup_committed" },
    ]);
  },
);

test("one settlement turn leases every delete task it is asked for", async () => {
  await seedCommittedCleanupPair();

  const leases = await db.transaction(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(
        asTestRaw<Transaction>(tx),
        {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 10,
          taskLimit: 2,
          leaseMs: 60_000,
          newLeaseToken: () => ERASE_CLEANUP_TOKEN,
        },
      ),
  );

  expect(
    leases.map(({ deleteOpstamp, deleteTaskCreatedAt, intentIds }) => ({
      deleteOpstamp,
      deleteTaskCreatedAt: deleteTaskCreatedAt.toString(),
      intentIds,
    })),
  ).toEqual([
    {
      deleteOpstamp: 42,
      deleteTaskCreatedAt: DELETE_TASK_CREATED_AT.toString(),
      intentIds: [FIRST_INTENT_ID],
    },
    {
      deleteOpstamp: 43,
      deleteTaskCreatedAt: LATER_DELETE_TASK_CREATED_AT.toString(),
      intentIds: [SECOND_INTENT_ID],
    },
  ]);
});

test("a settlement turn asked for one delete task leases one", async () => {
  await seedCommittedCleanupPair();

  const leases = await db.transaction(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(
        asTestRaw<Transaction>(tx),
        {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 10,
          taskLimit: 1,
          leaseMs: 60_000,
          newLeaseToken: () => ERASE_CLEANUP_TOKEN,
        },
      ),
  );

  expect(leases.map(({ deleteOpstamp }) => deleteOpstamp)).toEqual([42]);
});

test("settlement proves the lease against the instant its delete task carries", async () => {
  await setDatabaseClock(new Date("2026-08-25T12:00:00.000Z"));
  await db.execute(sql`SET search_path = public, pg_catalog`);
  await seedCommittedCleanupPair();
  const leases = await db.transaction(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(
        asTestRaw<Transaction>(tx),
        {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 10,
          taskLimit: 1,
          leaseMs: 60_000,
          newLeaseToken: () => ERASE_CLEANUP_TOKEN,
        },
      ),
  );
  const lease = leases.at(0);
  if (lease === undefined) {
    panic("Expected a projection settlement lease");
  }
  // Stands in for an index taking continuous appends: the one split still
  // below the opstamp was published after the delete task, so it holds none
  // of its revisions. Which splits that rule keeps is pinned in
  // `corpus-index-client.test.ts`; what this asserts is that the instant the
  // receipt carries reaches the engine at all, and that a lease can settle.
  const excludingClient = {
    readDeleteSettlements: async ({ tasks }) =>
      Result.ok(
        tasks.map(({ requiredOpstamp, deleteCreatedAt }) => {
          const excluded =
            deleteCreatedAt !== null &&
            Temporal.Instant.compare(
              deleteCreatedAt,
              DELETE_TASK_CREATED_AT,
            ) === 0;
          return Result.ok({
            requiredOpstamp,
            provingSplits: excluded ? 1 : 2,
            excludedSplits: excluded ? 1 : 0,
            laggingSplits: excluded ? 0 : 1,
            minAppliedOpstamp: excluded ? requiredOpstamp : requiredOpstamp - 1,
            settled: excluded,
            laggingProvingSplits: excluded
              ? []
              : [
                  {
                    splitId: "split-lagging",
                    state: "Published",
                    appliedOpstamp: requiredOpstamp - 1,
                    publishedAt: DELETE_TASK_CREATED_AT,
                    maturity: { type: "mature" },
                  } satisfies CorpusIndexSettlementSplit,
                ],
            laggingExcludedSplits: [],
          });
        }),
      ),
    search: async () => Result.ok({ numHits: 0, hits: [], snippets: [] }),
  } satisfies SettlementTestClient;

  const verified = await verifyOneSettlement(excludingClient, lease);
  if (verified.isErr()) {
    panic("Projection settlement verification failed", verified.error);
  }
  if (verified.value.status !== "verified") {
    panic("Projection settlement unexpectedly remained pending");
  }
  const proof = verified.value.proof;
  expect(
    await db.transaction(
      async (tx) =>
        await settleCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          proof,
        }),
    ),
  ).toBe(1);
  expect(
    await db
      .select({ status: corpusIndexProjectionIntents.status })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.id, FIRST_INTENT_ID)),
  ).toEqual([{ status: "settled" }]);
});

// A settlement turn whose verification outlives its lease finds a successor
// owning its revisions. The successor may be anywhere in its own turn by then,
// so each of its states is a release the outrun turn must survive.
const claimOutrunAndSuccessorLeases = async () => {
  await seedCommittedCleanupPair();
  // A lease written against a test clock in the past is already expired by the
  // database clock, which is the state the claim predicate re-leases.
  const outrunLeases = await db.transaction(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(
        asTestRaw<Transaction>(tx),
        {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 10,
          taskLimit: 1,
          leaseMs: 60_000,
          testNow: new Date("2026-08-25T12:00:00.000Z"),
          newLeaseToken: () => ERASE_CLEANUP_TOKEN,
        },
      ),
  );
  const outrun =
    outrunLeases.at(0) ?? panic("Expected a projection settlement lease");
  const successorLeases = await db.transaction(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(
        asTestRaw<Transaction>(tx),
        {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 10,
          taskLimit: 1,
          leaseMs: 60_000,
          newLeaseToken: () => SECOND_LEASE_TOKEN,
        },
      ),
  );
  const successor =
    successorLeases.at(0) ?? panic("Expected a successor settlement lease");
  expect(successor.intentIds).toEqual(outrun.intentIds);
  return { outrun, successor };
};

const releaseSettlementLease = async (
  lease: CorpusProjectionCleanupSettlementLease,
): Promise<number> =>
  await db.transaction(
    async (tx) =>
      await releaseCorpusProjectionCleanupSettlementTx(
        asTestRaw<Transaction>(tx),
        { lease },
      ),
  );

const readFirstIntentLease = async () =>
  await db
    .select({
      status: corpusIndexProjectionIntents.status,
      leaseToken: corpusIndexProjectionIntents.leaseToken,
    })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.id, FIRST_INTENT_ID));

test("a settlement release whose revisions a successor still holds keeps the successor's lease", async () => {
  const { outrun } = await claimOutrunAndSuccessorLeases();

  expect(await releaseSettlementLease(outrun)).toBe(0);
  expect(await readFirstIntentLease()).toEqual([
    { status: "cleanup_committed", leaseToken: SECOND_LEASE_TOKEN },
  ]);
});

test("a settlement release whose successor already released the revisions releases none", async () => {
  const { outrun, successor } = await claimOutrunAndSuccessorLeases();
  expect(await releaseSettlementLease(successor)).toBe(
    successor.intentIds.length,
  );

  expect(await releaseSettlementLease(outrun)).toBe(0);
  expect(await readFirstIntentLease()).toEqual([
    { status: "cleanup_committed", leaseToken: null },
  ]);
});

test("a settlement release whose successor already settled the revisions releases none", async () => {
  const { outrun, successor } = await claimOutrunAndSuccessorLeases();
  const verified = await verifyOneSettlement(
    settledProjectionClient,
    successor,
  );
  if (verified.isErr()) {
    panic("Successor settlement verification failed", verified.error);
  }
  if (verified.value.status !== "verified") {
    panic("Successor settlement unexpectedly remained pending");
  }
  const proof = verified.value.proof;
  expect(
    await db.transaction(
      async (tx) =>
        await settleCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          proof,
        }),
    ),
  ).toBe(successor.intentIds.length);

  expect(await releaseSettlementLease(outrun)).toBe(0);
  expect(await readFirstIntentLease()).toEqual([
    { status: "settled", leaseToken: null },
  ]);
});

const rejectionMessages = (error: unknown): string[] => {
  const messages: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages;
};

/** The decision is retired (its state desires erasure) and then deleted. */
const orphanErasedDecision = async (): Promise<void> => {
  await db.transaction(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ projectionEpoch: 2n })
      .where(eq(caseLawDecisions.id, DECISION_ID));
    await tx
      .update(corpusIndexProjectionStates)
      .set({
        desiredAction: "erase",
        desiredEpoch: 2n,
        desiredFingerprint: null,
        desiredIndexId: null,
      })
      .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID));
  });
  await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, DECISION_ID));
};

test("an erasure outlives the deletion of its canonical row", async () => {
  await orphanErasedDecision();

  const erasureNow = new Date("2032-03-04T05:06:07.000Z");
  await setDatabaseClock(erasureNow);
  const applied = await withDatabaseClock(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(tx, {
        family: "case_law",
        generation: "case_law_v5",
        limit: 10,
      }),
  );
  expect(applied).toMatchObject({
    claimedCount: 1,
    appliedEntityIds: [DECISION_ID],
  });
  expect(
    await db
      .select({
        action: corpusIndexProjectionStates.appliedAction,
        epoch: corpusIndexProjectionStates.appliedEpoch,
        updatedAt: corpusIndexProjectionStates.updatedAt,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID)),
  ).toEqual([{ action: "erase", epoch: 2n, updatedAt: erasureNow }]);

  // Without a canonical row nothing may change what the state desires, and
  // no state may be created for it.
  const revived: unknown = await db
    .update(corpusIndexProjectionStates)
    .set({
      desiredAction: "upsert",
      desiredEpoch: 3n,
      desiredFingerprint: SECOND_FINGERPRINT,
      desiredIndexId: INDEX_ID,
    })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID))
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(rejectionMessages(revived)).toContain(
    "corpus index desired epoch must match the canonical row",
  );
  const inserted: unknown = await db
    .insert(corpusIndexProjectionStates)
    .values({
      family: "case_law",
      generation: "case_law_v5",
      entityId: ERASE_DECISION_ID,
      desiredAction: "erase",
      desiredEpoch: 1n,
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(rejectionMessages(inserted)).toContain(
    "corpus index desired epoch must match the canonical row",
  );
});

const LEGISLATION_SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-000000000217",
);
const LEGISLATION_DOCUMENT_ID = toSafeId<"legislationDocument">(
  "0198e331-e578-7000-8000-000000000218",
);

test("a legislation erasure outlives the deletion of its canonical row", async () => {
  await db.insert(legislationSources).values({
    id: LEGISLATION_SOURCE_ID,
    adapterKey: "projection-store-test",
    name: "Projection store test",
  });
  await db.insert(legislationDocuments).values({
    id: LEGISLATION_DOCUMENT_ID,
    sourceId: LEGISLATION_SOURCE_ID,
    eli: "eli/cz/sb/2026/1",
    title: "Test act",
    country: "CZE",
    language: "cs",
    contentHash: "e".repeat(64),
    projectionEpoch: 2n,
  });
  await db.insert(corpusIndexGenerations).values({
    family: "legislation",
    generation: "legislation_v2",
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.legislation_v2,
    ),
    status: "building",
  });
  await db.insert(corpusIndexProjectionStates).values({
    family: "legislation",
    generation: "legislation_v2",
    entityId: LEGISLATION_DOCUMENT_ID,
    desiredAction: "erase",
    desiredEpoch: 2n,
    updatedAt: INITIAL_RUNNABLE_AT,
  });
  await db
    .delete(legislationDocuments)
    .where(eq(legislationDocuments.id, LEGISLATION_DOCUMENT_ID));

  const erasureNow = new Date("2032-03-04T05:06:07.000Z");
  await setDatabaseClock(erasureNow);
  const applied = await withDatabaseClock(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(tx, {
        family: "legislation",
        generation: "legislation_v2",
        limit: 10,
      }),
  );
  expect(applied).toMatchObject({
    claimedCount: 1,
    appliedEntityIds: [LEGISLATION_DOCUMENT_ID],
  });
  expect(
    await db
      .select({
        action: corpusIndexProjectionStates.appliedAction,
        epoch: corpusIndexProjectionStates.appliedEpoch,
        updatedAt: corpusIndexProjectionStates.updatedAt,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, LEGISLATION_DOCUMENT_ID)),
  ).toEqual([{ action: "erase", epoch: 2n, updatedAt: erasureNow }]);

  const revived: unknown = await db
    .update(corpusIndexProjectionStates)
    .set({ desiredAction: "upsert", desiredEpoch: 3n })
    .where(eq(corpusIndexProjectionStates.entityId, LEGISLATION_DOCUMENT_ID))
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(rejectionMessages(revived)).toContain(
    "corpus index desired epoch must match the canonical row",
  );
});

test("an orphaned erasure cannot move its desired epoch alone", async () => {
  await orphanErasedDecision();

  const bumped: unknown = await db
    .update(corpusIndexProjectionStates)
    .set({ desiredEpoch: 3n })
    .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID))
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(rejectionMessages(bumped)).toContain(
    "corpus index desired epoch must match the canonical row",
  );
  expect(
    await db
      .select({ epoch: corpusIndexProjectionStates.desiredEpoch })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID)),
  ).toEqual([{ epoch: 2n }]);
});

test("an orphaned erasure applies only after its applied upsert settles", async () => {
  const lease =
    (
      await db.transaction(
        async (tx) =>
          await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
            family: "case_law",
            generation: "case_law_v5",
            limit: 10,
            leaseMs: LEASE_MS,
            newIntentId: () => FIRST_INTENT_ID,
            newLeaseToken: () => FIRST_LEASE_TOKEN,
          }),
      )
    ).at(0) ?? panic("Expected a projection lease");
  // Accepted far enough in the past that the append is published, so the
  // cleanup the erasure schedules is claimable at once.
  const acceptedAt = new Date(
    Date.now() -
      corpusIndexAppendPublishDelayMs(CORPUS_INDEX_MANIFESTS.case_law_v5) -
      1000,
  );
  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
          testNow: acceptedAt,
        }),
    ),
  ).toBe("started");
  expect(
    await db.transaction(
      async (tx) =>
        await acceptAndProveAppend(asTestRaw<Transaction>(tx), {
          lease,
          acceptedAt,
        }),
    ),
  ).toMatchObject({ status: "applied", entityId: DECISION_ID });
  await orphanErasedDecision();

  const markErased = async (): Promise<unknown> =>
    await db
      .update(corpusIndexProjectionStates)
      .set({
        appliedAction: "erase",
        appliedEpoch: 2n,
        appliedRevision: null,
        appliedFingerprint: null,
        appliedIndexId: null,
      })
      .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID))
      .then(
        () => null,
        (error: unknown) => error,
      );
  expect(rejectionMessages(await markErased())).toContain(
    "erased corpus index state requires every prior revision settled",
  );

  const scheduled = await db.transaction(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 10,
      }),
  );
  expect(scheduled).toMatchObject({
    claimedCount: 1,
    scheduledRevisions: [FIRST_INTENT_ID],
    appliedEntityIds: [],
  });
  expect(rejectionMessages(await markErased())).toContain(
    "erased corpus index state requires every prior revision settled",
  );

  const cleanup = await db.transaction(
    async (tx) =>
      (
        await claimCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: "case_law_v5",
          indexId: INDEX_ID,
          limit: 10,
          leaseMs: 60_000,
          newLeaseToken: () => CLEANUP_LEASE_TOKEN,
        })
      ).leases,
  );
  expect(cleanup.map(({ intentId }) => intentId)).toEqual([FIRST_INTENT_ID]);
  expect(
    await db.transaction(
      async (tx) =>
        await recordCorpusProjectionDeleteTx(asTestRaw<Transaction>(tx), {
          intentIds: [FIRST_INTENT_ID],
          indexId: INDEX_ID,
          leaseToken: CLEANUP_LEASE_TOKEN,
          deleteOpstamp: 44,
          deleteTaskCreatedAt: DELETE_TASK_CREATED_AT,
        }),
    ),
  ).toBe(1);
  const proof = await verifySettlement({
    intentIds: [FIRST_INTENT_ID],
    deleteOpstamp: 44,
  });
  expect(
    await db.transaction(
      async (tx) =>
        await settleCorpusProjectionCleanupTx(asTestRaw<Transaction>(tx), {
          proof,
        }),
    ),
  ).toBe(1);

  const applied = await db.transaction(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(asTestRaw<Transaction>(tx), {
        family: "case_law",
        generation: "case_law_v5",
        limit: 10,
      }),
  );
  expect(applied.appliedEntityIds).toEqual([DECISION_ID]);
  expect(
    await db
      .select({
        action: corpusIndexProjectionStates.appliedAction,
        epoch: corpusIndexProjectionStates.appliedEpoch,
        revision: corpusIndexProjectionStates.appliedRevision,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, DECISION_ID)),
  ).toEqual([{ action: "erase", epoch: 2n, revision: null }]);
});
