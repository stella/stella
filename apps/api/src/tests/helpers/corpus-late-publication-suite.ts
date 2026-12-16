import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { chunk } from "@stll/concurrency/chunk";
import { waitFor } from "@stll/test-kit";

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
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  type CorpusIndexClient,
  getCorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";
import { SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE } from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexConfigFromManifest,
  type CorpusIndexManifest,
  corpusIndexManifestDigest,
  corpusIndexRevisionRetrieval,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusProjectionAppendPaceBudget,
  createCorpusProjectionAppendPacer,
} from "@/api/lib/legal-search/corpus-index-projection-append-pacer";
import {
  claimCorpusProjectionCleanupSettlementTx,
  claimCorpusProjectionCleanupTx,
  CorpusProjectionCleanupSettlementProof,
  recordCorpusProjectionDeleteTx,
  settleCorpusProjectionCleanupTx,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import { coalescedCorpusProjectionDeleteBatch } from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import { ensureCorpusProjectionDesiredStateTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  censusCorpusProjectionRevisions,
  corpusIndexAppendPublishDelayMs,
  deleteCorpusProjectionRevisions,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import { executeCorpusProjectionAppendCycle } from "@/api/lib/legal-search/corpus-index-projection-executor";
import { drainCorpusProjectionProofs } from "@/api/lib/legal-search/corpus-index-projection-prover";
import { createCorpusProjectionPublicationLog } from "@/api/lib/legal-search/corpus-index-projection-publication";
import { lifecycleIs } from "@/api/lib/legal-search/corpus-index-projection-sql";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  corpusEngineMutationBase,
  waitForEveryShardPublished,
} from "@/api/tests/helpers/corpus-engine-publication";
import { travelCorpusProjectionClock } from "@/api/tests/helpers/corpus-projection-lifecycle-guard-off";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { polledSettlement } from "@/api/tests/helpers/corpus-settlement-verdict";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * Late publication and retirement against the engine itself, in a generation
 * whose readers address the named copy (case_law_v11) and in one whose
 * readers rank every copy the index holds (legislation_v2):
 *
 * - a revision the engine publishes well after its old proof deadline is not
 *   retired: the engine's shard positions show it unpublished, so it waits,
 *   and it is applied once published, with exactly one copy in the index;
 * - a revision the engine was given twice counts in excess and retires; its
 *   cleanup runs to settlement against the engine, the entity is appended
 *   again, and afterwards exactly one copy remains and no text of the retired
 *   copy is found by a search.
 *
 * Opt-in like the other engine suites: STELLA_RUN_CORPUS_ENGINE_TESTS=true
 * with the pinned engine serving its REST API at the test endpoints. Postgres
 * is PGlite. Each generation's index is created with a commit window of
 * seconds; the store counts barriers from the generation's manifest, so the
 * drains are given clocks relative to the recorded acceptance.
 */

const COMMIT_TIMEOUT_SECS = 10;
const TEST_TIMEOUT_MS = 600_000;
const SETTLE_TIMEOUT_MS = 300_000;
const POLL_MS = 2000;
const INDEX_CREATE_TIMEOUT_MS = 60_000;
/** The shortest lease the store takes; a later poll may claim again after it. */
const SETTLEMENT_LEASE_MS = 5000;
/** Past any maturation period, so a settlement proof is not held back. */
const PAST_MATURATION_HOURS = 24 * 8;

const engine = getCorpusIndexClient("q09");

let pglite: PGlite;
let db: ReturnType<typeof drizzle>;

const runInTransaction = async <TResult>(
  operation: (tx: Transaction) => Promise<TResult>,
): Promise<TResult> =>
  await db.transaction(async (tx) => await operation(testTransaction(tx)));

/** The text the next appended revisions carry, so a copy's text is its own. */
let payloadText = "";

let nextRow = 1;

const LEGISLATION_SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-0000000e7f71",
);
const CASE_LAW_SOURCE_ID = createSafeId<"caseLawSource">();

const statesOf = async (entityIds: readonly string[]) =>
  await db
    .select()
    .from(corpusIndexProjectionStates)
    .where(inArray(corpusIndexProjectionStates.entityId, [...entityIds]));

const intentsOf = async (entityIds: readonly string[]) =>
  await db
    .select()
    .from(corpusIndexProjectionIntents)
    .where(inArray(corpusIndexProjectionIntents.entityId, [...entityIds]));

const indexOf = async (entityIds: readonly string[]): Promise<string> =>
  (await statesOf(entityIds)).at(0)?.desiredIndexId ??
  panic("A seeded entity has no index");

/** The database clock, which a cleanup claim is due by. */
const databaseNow = async (): Promise<Date> => {
  const row = (
    await db.execute<{ ms: number }>(
      sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`,
    )
  ).rows.at(0);
  return new Date(row?.ms ?? panic("The database clock is missing"));
};

/** The latest acceptance among the entities' revisions, plus `afterMs`. */
const afterAcceptance = async (
  entityIds: readonly string[],
  afterMs: number,
): Promise<Date> => {
  const row = (
    await db.execute<{ ms: number | null }>(
      sql`SELECT (extract(epoch FROM max(${corpusIndexProjectionIntents.appendCommittedAt})) * 1000 + ${afterMs})::float8 AS ms
        FROM ${corpusIndexProjectionIntents}
        WHERE ${inArray(corpusIndexProjectionIntents.entityId, [...entityIds])}
          AND ${corpusIndexProjectionIntents.appendCommittedAt} IS NOT NULL`,
    )
  ).rows.at(0);
  return new Date(row?.ms ?? panic("No accepted revision"));
};

type GenerationCaseSpec = {
  label: string;
  family: CorpusFamily;
  manifest: CorpusIndexManifest;
  /** Seed `count` canonical rows and their desired states; return their ids. */
  seed: (count: number) => Promise<string[]>;
};

/** The entities as a subject scope of the family's own id type. */
const targetOf = (family: CorpusFamily, entityIds: readonly string[]) => {
  switch (family) {
    case "legislation":
      return {
        family,
        generation: CORPUS_INDEX_MANIFESTS.legislation_v2.generation,
        scope: {
          type: "subjects",
          entityIds: entityIds.map((id) => toSafeId<"legislationDocument">(id)),
        },
      } as const;
    case "case_law":
      return {
        family,
        generation: CORPUS_INDEX_MANIFESTS.case_law_v11.generation,
        scope: {
          type: "subjects",
          entityIds: entityIds.map((id) => toSafeId<"caseLawDecision">(id)),
        },
      } as const;
    default:
      family satisfies never;
      return panic(`Unhandled family: ${String(family)}`);
  }
};

type ClaimInput = {
  entityIds: readonly string[];
  indexId: string;
  testNow: Date;
};

/**
 * One generation under test, with the executor, the drain and the cleanup
 * claims bound to its family, so the cases share their scenarios.
 */
const generationCase = (spec: GenerationCaseSpec) => ({
  ...spec,
  appendCycle: async (
    entityIds: readonly string[],
    client: Pick<CorpusIndexClient, "ingestQueuedBatch">,
  ) =>
    await executeCorpusProjectionAppendCycle({
      runInTransaction,
      client,
      pacer: createCorpusProjectionAppendPacer({
        budget: corpusProjectionAppendPaceBudget(1),
        schedule: SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE,
      }),
      ...targetOf(spec.family, entityIds),
      limit: entityIds.length,
      fillWindowMs: 60_000,
      payloadReadConcurrency: 2,
      retryDelayMs: 5000,
      payloadRetryLimit: 3,
      payloadReader: async () =>
        Result.ok({
          text: payloadText,
          ast: null,
          storedAst: { type: "absent" } as const,
        }),
    }),
  /** A drain on the database clock, with a log of its own like `drainAt`. */
  drainNow: async (entityIds: readonly string[]) =>
    await drainCorpusProjectionProofs({
      runInTransaction,
      client: engine,
      log: createCorpusProjectionPublicationLog(),
      ...targetOf(spec.family, entityIds),
    }),
  drainAt: async (entityIds: readonly string[], testNow: Date) =>
    await drainCorpusProjectionProofs({
      runInTransaction,
      client: engine,
      // A log per drain: these drains date readings at a test clock ahead
      // of the engine, and a reading kept across drains would then claim
      // acceptances made after it was actually taken.
      log: createCorpusProjectionPublicationLog(),
      ...targetOf(spec.family, entityIds),
      testNow,
    }),
  claimCleanup: async (tx: Transaction, claim: ClaimInput) =>
    await claimCorpusProjectionCleanupTx(tx, {
      ...targetOf(spec.family, claim.entityIds),
      indexId: claim.indexId,
      limit: 16,
      leaseMs: 60_000,
      testNow: claim.testNow,
    }),
  claimSettlement: async (tx: Transaction, claim: ClaimInput) =>
    await claimCorpusProjectionCleanupSettlementTx(tx, {
      ...targetOf(spec.family, claim.entityIds),
      indexId: claim.indexId,
      limit: 16,
      taskLimit: 4,
      leaseMs: SETTLEMENT_LEASE_MS,
      testNow: claim.testNow,
    }),
});

type GenerationCase = ReturnType<typeof generationCase>;

const seedLegislation = async (count: number): Promise<string[]> => {
  const ids = Array.from({ length: count }, (_unused, offset) =>
    toSafeId<"legislationDocument">(
      `0198e331-e578-7000-8000-${String(970_000_000_000 + nextRow + offset).padStart(12, "0")}`,
    ),
  );
  await db.insert(legislationDocuments).values(
    ids.map((id, offset) => ({
      id,
      sourceId: LEGISLATION_SOURCE_ID,
      eli: `eli/cz/sb/2018/${String(nextRow + offset)}`,
      title: `Late act ${String(nextRow + offset)}`,
      country: "CZE",
      language: "cs",
      documentType: "act",
      status: "current",
      effectiveDate: "2018-01-01",
      versionValidFrom: "2018-01-01",
      versionValidTo: null,
      contentHash: "d".repeat(64),
      textS3Key: `test-corpus/late/${id}`,
      projectionEpoch: 1n,
    })),
  );
  nextRow += count;
  await runInTransaction(async (tx) => {
    await Promise.all(
      ids.map(
        async (entityId) =>
          await ensureCorpusProjectionDesiredStateTx(
            tx,
            { family: "legislation", entityId },
            CORPUS_INDEX_MANIFESTS.legislation_v2.generation,
          ),
      ),
    );
  });
  return ids.map(String);
};

const seedCaseLaw = async (count: number): Promise<string[]> => {
  const ids = Array.from({ length: count }, () =>
    createSafeId<"caseLawDecision">(),
  );
  await db.insert(caseLawDecisions).values(
    ids.map((id, offset) => ({
      id,
      sourceId: CASE_LAW_SOURCE_ID,
      caseNumber: `1 Cdo ${String(nextRow + offset)}/2026`,
      court: "Najvyšší súd",
      country: "SVK",
      language: "sk",
      fulltext: "Rozhodnutie.",
      contentHash: "e".repeat(64),
      textS3Key: `test-corpus/late/${id}`,
    })),
  );
  nextRow += count;
  await runInTransaction(async (tx) => {
    await Promise.all(
      ids.map(
        async (entityId) =>
          await ensureCorpusProjectionDesiredStateTx(
            tx,
            { family: "case_law", entityId },
            CORPUS_INDEX_MANIFESTS.case_law_v11.generation,
          ),
      ),
    );
  });
  return ids.map(String);
};

const LEGISLATION = generationCase({
  label: "a generation whose readers rank every copy (legislation_v2)",
  family: "legislation",
  manifest: CORPUS_INDEX_MANIFESTS.legislation_v2,
  seed: seedLegislation,
});
const CASE_LAW = generationCase({
  label: "a generation whose readers address the named copy (case_law_v11)",
  family: "case_law",
  manifest: CORPUS_INDEX_MANIFESTS.case_law_v11,
  seed: seedCaseLaw,
});

/** Exact document counts of every revision the entities ever had. */
const countsOfEveryRevision = async (
  indexId: string,
  entityIds: readonly string[],
): Promise<Map<string, number>> => {
  const revisions = (await intentsOf(entityIds)).map(({ id }) => id);
  const pages = await Promise.all(
    chunk(revisions, 128).map(
      async (page) =>
        await censusCorpusProjectionRevisions({
          client: engine,
          indexId,
          revisions: page,
        }),
    ),
  );
  return new Map(
    pages.flatMap((census) =>
      census.isOk()
        ? census.value.present.map(
            ({ revision, documentCount }) => [revision, documentCount] as const,
          )
        : panic("census failed", census.error),
    ),
  );
};

/**
 * Exactly one copy per entity: the revision its state names holds every
 * document it wrote, and no other revision of the entity holds any.
 */
const expectExactlyOneCopy = async (
  indexId: string,
  entityIds: readonly string[],
) => {
  const counts = await countsOfEveryRevision(indexId, entityIds);
  const intents = await intentsOf(entityIds);
  for (const state of await statesOf(entityIds)) {
    const named = intents.find(({ id }) => id === state.appliedRevision);
    expect(named?.status).toBe("applied");
    const own = intents.filter(({ entityId }) => entityId === state.entityId);
    expect(
      own.map(({ id }) => ({ id, documents: counts.get(id) ?? 0 })),
    ).toEqual(
      own.map(({ id }) => ({
        id,
        documents:
          id === named?.id
            ? (named.expectedDocumentCount ?? panic("No document count"))
            : 0,
      })),
    );
  }
};

/** Documents a search for `token` in the passage text finds. */
const hitsFor = async (indexId: string, token: string): Promise<number> => {
  const searched = await engine.search({
    observer: "unobserved",
    indexId,
    query: `text:${token}`,
    maxHits: 0,
  });
  return searched.isOk()
    ? searched.value.numHits
    : panic("search failed", searched.error);
};

/**
 * Run the cleanup of the entities' retired revisions to settlement against
 * the engine, as the daemon's cleanup pass does: claim, delete, record, then
 * prove the delete applied to every split and settle.
 */
const cleanUpToSettlement = async (
  generation: GenerationCase,
  entityIds: readonly string[],
  indexId: string,
  testNow: Date,
) => {
  const claim = { entityIds, indexId, testNow };
  const { leases } = await runInTransaction(
    async (tx) => await generation.claimCleanup(tx, claim),
  );
  const leaseToken = leases.at(0)?.leaseToken ?? panic("Nothing to clean up");
  const intentIds = leases.map(({ intentId }) => intentId);
  const task = await deleteCorpusProjectionRevisions({
    client: engine,
    request: coalescedCorpusProjectionDeleteBatch(indexId, intentIds),
  });
  if (task.isErr()) {
    throw task.error;
  }
  await runInTransaction(
    async (tx) =>
      await recordCorpusProjectionDeleteTx(tx, {
        intentIds,
        indexId,
        leaseToken,
        deleteOpstamp: task.value.opstamp,
        deleteTaskCreatedAt: task.value.createdAt,
        testNow,
      }),
  );
  const settled = await waitFor(
    async () => {
      // Each poll claims at the database clock, so a lease a poll left
      // behind expires for a later one.
      const claimedAt = await databaseNow();
      const settlementLeases = await runInTransaction(
        async (tx) =>
          await generation.claimSettlement(tx, {
            ...claim,
            testNow: claimedAt,
          }),
      );
      const verdicts = await CorpusProjectionCleanupSettlementProof.verifyAll({
        client: engine,
        indexId,
        leases: settlementLeases,
        testNow: task.value.createdAt.add({ hours: PAST_MATURATION_HOURS }),
      });
      const proofs = verdicts.flatMap((verdict) => {
        const result = polledSettlement(verdict);
        return result?.status === "verified" ? [result.proof] : [];
      });
      if (proofs.length === 0) {
        return undefined;
      }
      return await Promise.all(
        proofs.map(
          async (proof) =>
            await runInTransaction(
              async (tx) =>
                await settleCorpusProjectionCleanupTx(tx, {
                  proof,
                  testNow: claimedAt,
                }),
            ),
        ),
      );
    },
    {
      description: `the delete of ${indexId}'s retired revisions to settle`,
      intervalMs: POLL_MS,
      timeoutMs: SETTLE_TIMEOUT_MS,
    },
  );
  expect(settled.reduce((total, count) => total + count, 0)).toBe(
    intentIds.length,
  );
};

/**
 * The generation's own index configuration, on a commit window of seconds and
 * with merges off: the engine applies a delete only to mature splits, and
 * with no merge policy every split is mature at once, so a delete settles in
 * the test's time. The typed client admits only the production merge policy,
 * so the index is created over the REST API.
 */
const createEngineIndex = async (
  { manifest }: GenerationCase,
  indexId: string,
) => {
  const config = corpusIndexConfigFromManifest(manifest, indexId);
  const response = await fetch(`${corpusEngineMutationBase()}/api/v1/indexes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...config,
      indexing_settings: {
        ...config.indexing_settings,
        commit_timeout_secs: COMMIT_TIMEOUT_SECS,
        merge_policy: { type: "no_merge" },
      },
    }),
    signal: AbortSignal.timeout(INDEX_CREATE_TIMEOUT_MS),
  });
  if (!response.ok) {
    panic(
      `create ${indexId}: ${String(response.status)} ${await response.text()}`,
    );
  }
};

/** Each family's generation under test, so a suite file names one. */
const GENERATION_CASES = {
  legislation: LEGISLATION,
  case_law: CASE_LAW,
} as const satisfies Record<CorpusFamily, GenerationCase>;

/**
 * The scenarios against one generation. One suite file per generation, so
 * the engine runner gives each its own lane: the delete settlement each
 * waits for dominates the run.
 */
export const describeLatePublication = (family: CorpusFamily) =>
  describe("late publication and retirement", () => {
    // timeout: builds the PGlite schema and registers both generations.
    beforeAll(async () => {
      pglite = await createTestPglite();
      await optOutOfCorpusProjectionSeedingGuard(pglite, {
        reason:
          "Runs the append executor, proof drain and cleanup against the engine on canonical rows this suite stands up as fixtures; desired states are derived by the desired-state owner.",
      });
      db = drizzle({ client: pglite });
      await db.insert(corpusIndexGenerations).values(
        [LEGISLATION, CASE_LAW].map(({ manifest }) => ({
          family: manifest.family,
          generation: manifest.generation,
          cluster: manifest.cluster,
          manifestDigest: corpusIndexManifestDigest(manifest),
          status: "building" as const,
        })),
      );
      await db.insert(legislationSources).values({
        id: LEGISLATION_SOURCE_ID,
        adapterKey: "projection-late-publication-contract",
        name: "Projection late publication contract",
        descriptor: null,
      });
      await db.insert(caseLawSources).values(
        caseLawSourceRow({
          adapterKey: "projection-late-publication-contract",
          id: CASE_LAW_SOURCE_ID,
          name: "Projection late publication contract",
        }),
      );
    }, 120_000);

    afterAll(async () => {
      await pglite.close();
    });

    describe.each([GENERATION_CASES[family]])("$label", (generation) => {
      const delayMs = corpusIndexAppendPublishDelayMs(generation.manifest);
      let indexId = "";

      // timeout: creates the generation's index on the engine.
      beforeAll(async () => {
        const [probe] = await generation.seed(1);
        indexId = await indexOf([probe ?? panic("No probe entity")]);
        await createEngineIndex(generation, indexId);
        expect(corpusIndexRevisionRetrieval(generation.manifest).type).toBe(
          generation === CASE_LAW ? "stored" : "query_only",
        );
      }, 120_000);

      // timeout: an append, the engine's commit window and publication.
      test(
        "a revision published after its old proof deadline waits instead of retiring, and is applied with exactly one copy",
        async () => {
          const entityIds = await generation.seed(2);
          payloadText = `zqlate${generation.manifest.generation.replaceAll("_", "")}`;
          expect(await generation.appendCycle(entityIds, engine)).toMatchObject(
            {
              accepted: 2,
            },
          );
          // Twice the publish delay past acceptance, usually with the engine
          // not yet published: the old rule retired here; the positions keep
          // it. The engine may already have published within its commit
          // window; then the drain applies what it published, and retires
          // nothing either way.
          const early = await generation.drainAt(
            entityIds,
            await afterAcceptance(entityIds, 2 * delayMs + 1000),
          );
          expect(early.retired).toBe(0);
          const statuses = (await intentsOf(entityIds)).map(
            ({ status }) => status,
          );
          expect(
            statuses.filter((status) => status === "applied"),
          ).toHaveLength(early.applied);
          expect(
            statuses.filter((status) => status === "append_committed"),
          ).toHaveLength(2 - early.applied);

          await waitForEveryShardPublished(indexId);
          expect(
            await generation.drainAt(
              entityIds,
              await afterAcceptance(entityIds, 2 * delayMs + 1000),
            ),
          ).toMatchObject({ retired: 0, applied: 2 - early.applied });
          await expectExactlyOneCopy(indexId, entityIds);
        },
        TEST_TIMEOUT_MS,
      );

      // timeout: two appends, a delete settled against the engine, and publication.
      test(
        "a doubled request retires, its cleanup settles, and only the re-append's copy remains with no stray text",
        async () => {
          const entityIds = await generation.seed(1);
          const retiredText = `zqstray${generation.manifest.generation.replaceAll("_", "")}`;
          const keptText = `zqkept${generation.manifest.generation.replaceAll("_", "")}`;
          payloadText = retiredText;
          const twice: Pick<CorpusIndexClient, "ingestQueuedBatch"> = {
            ingestQueuedBatch: async (input) => {
              const first = await engine.ingestQueuedBatch(input);
              expect(first.type).toBe("committed");
              return await engine.ingestQueuedBatch(input);
            },
          };
          expect(await generation.appendCycle(entityIds, twice)).toMatchObject({
            accepted: 1,
          });
          await waitForEveryShardPublished(indexId);
          expect(await hitsFor(indexId, retiredText)).toBeGreaterThan(0);
          // The store counts the barrier from the manifest's commit window; this
          // index's is seconds and every shard has published, so the barrier is
          // moved to the present. A cleanup claim is due by the database clock,
          // which a test clock cannot move.
          await travelCorpusProjectionClock(pglite, async () => {
            await db
              .update(corpusIndexProjectionIntents)
              .set({ appendPublishBarrierAt: sql`clock_timestamp()` })
              .where(inArray(corpusIndexProjectionIntents.entityId, entityIds));
          });
          // An excess count retires at once, on the database clock.
          expect(await generation.drainNow(entityIds)).toMatchObject({
            retired: 1,
            applied: 0,
          });

          await cleanUpToSettlement(
            generation,
            entityIds,
            indexId,
            await databaseNow(),
          );
          expect(await hitsFor(indexId, retiredText)).toBe(0);

          await db
            .update(corpusIndexProjectionStates)
            .set({ retryNotBefore: new Date(0) })
            .where(
              and(
                inArray(corpusIndexProjectionStates.entityId, entityIds),
                lifecycleIs(
                  corpusIndexProjectionStates.workStatus,
                  "retry_scheduled",
                ),
              ),
            );
          payloadText = keptText;
          expect(await generation.appendCycle(entityIds, engine)).toMatchObject(
            {
              accepted: 1,
            },
          );
          await waitForEveryShardPublished(indexId);
          expect(
            await generation.drainAt(
              entityIds,
              await afterAcceptance(entityIds, delayMs + 1000),
            ),
          ).toMatchObject({ applied: 1 });
          await expectExactlyOneCopy(indexId, entityIds);
          expect(await hitsFor(indexId, retiredText)).toBe(0);
          expect(await hitsFor(indexId, keptText)).toBeGreaterThan(0);
        },
        TEST_TIMEOUT_MS,
      );
    });
  });
