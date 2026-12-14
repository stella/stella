import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { chunk } from "@stll/concurrency/chunk";
import { waitFor } from "@stll/test-kit";

import type { Transaction } from "@/api/db/root";
import {
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import {
  type CorpusIndexClient,
  getCorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";
import {
  type CorpusIndexIngestOutcome,
  SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE,
} from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexConfigFromManifest,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusProjectionAppendPaceBudget,
  createCorpusProjectionAppendPacer,
} from "@/api/lib/legal-search/corpus-index-projection-append-pacer";
import { deriveCorpusIndexProjectionDescriptor } from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { legislationProjectionInputFromCanonical } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  censusCorpusProjectionRevisions,
  corpusIndexAppendPublishDelayMs,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import { executeCorpusProjectionAppendCycle } from "@/api/lib/legal-search/corpus-index-projection-executor";
import { drainCorpusProjectionProofs } from "@/api/lib/legal-search/corpus-index-projection-prover";
import { createCorpusProjectionPublicationLog } from "@/api/lib/legal-search/corpus-index-projection-publication";
import {
  recordAcceptedCorpusProjectionAppendsTx,
  reserveCorpusProjectionIntentsTx,
  startCorpusProjectionAppendTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";
import {
  createRawCorpusEngineIndex,
  waitForEveryShardPublished,
} from "@/api/tests/helpers/corpus-engine-publication";
import { seedCorpusProjectionIntentHistory } from "@/api/tests/helpers/corpus-projection-lifecycle-guard-off";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * The queued append path against the engine itself. A queued request returns
 * once the engine holds the documents in its write-ahead log; they become
 * searchable on the engine's own commit timer, and only the proof drain's
 * exact census applies them.
 *
 * - a queued request is searchable within twice the publish delay of its
 *   send with no further request;
 * - an append cycle that stops right after the engine accepted converges, by
 *   a later drain alone, to exactly one applied copy of each revision;
 * - a revision the engine never published (a lost write-ahead log) is
 *   retired once the engine's shard positions prove it final, and applied
 *   once appended again;
 * - a request delivered twice counts in excess and is never applied;
 * - queued requests cut no more splits than waited ones for the same input,
 *   and the suite prints both chains' decisions per second as measured here.
 *
 * Opt-in like the other engine suites: STELLA_RUN_CORPUS_ENGINE_TESTS=true
 * with the pinned engine serving its REST API at the test endpoints. Postgres
 * is PGlite. The engine indexes are created with a short commit window, so
 * publication takes seconds; the store still counts its barrier from the
 * generation's manifest, so the drain is given a clock past it.
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

const COMMIT_TIMEOUT_SECS = 5;
/** Two publish delays at this commit window: the bound visibility is held to. */
const QUEUED_VISIBILITY_BOUND_MS = 2 * (COMMIT_TIMEOUT_SECS * 1000 + 5000);
const POLL_MS = 500;
const TEST_TIMEOUT_MS = 300_000;
/** Decision-sized revisions: four passages of 16 KiB. */
const PASSAGES_PER_REVISION = 4;
const PASSAGE_BODY = "x".repeat(16 * 1024);
/** Revisions per request and requests per chain for the throughput pair. */
const REVISIONS_PER_REQUEST = 96;
const CHAIN_REQUESTS = 6;

const MANIFEST = CORPUS_INDEX_MANIFESTS.legislation_v2;
const TARGET = {
  family: "legislation",
  generation: MANIFEST.generation,
} as const;
const PUBLISH_DELAY_MS = corpusIndexAppendPublishDelayMs(MANIFEST);
const EPOCH = 1n;
const SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-0000000e7f01",
);
const PAYLOAD = {
  text: "A published act.",
  ast: null,
  storedAst: { type: "absent" },
} as const;

/** Index ids of this run, so a rerun against the same engine starts fresh. */
const RUN = Bun.randomUUIDv7().replaceAll("-", "");

const engine = getCorpusIndexClient("q09");

type SyntheticRevision = {
  revision: ReturnType<typeof syntheticRevisionId>;
  ndjson: string;
};

const syntheticRevisionId = (chain: number, revision: number) =>
  toSafeId<"corpusIndexProjectionIntent">(
    `0198e331-e578-7000-8000-${String(800_000_000_000 + chain * 100_000 + revision).padStart(12, "0")}`,
  );

/** One chain's requests: `CHAIN_REQUESTS` of `REVISIONS_PER_REQUEST` revisions. */
const syntheticChain = (chain: number): SyntheticRevision[][] =>
  Array.from({ length: CHAIN_REQUESTS }, (_request, request) =>
    Array.from({ length: REVISIONS_PER_REQUEST }, (_revision, index) => {
      const revision = syntheticRevisionId(
        chain,
        request * REVISIONS_PER_REQUEST + index,
      );
      return {
        revision,
        ndjson: Array.from(
          { length: PASSAGES_PER_REVISION },
          (_line, passage) =>
            JSON.stringify({
              document_id: `${revision}:${passage}`,
              projection_revision: revision,
              body: PASSAGE_BODY,
            }),
        ).join("\n"),
      };
    }),
  );

/** Exact per-revision document counts, one census per page of 128. */
const exactCounts = async (
  indexId: string,
  revisions: readonly ReturnType<typeof syntheticRevisionId>[],
): Promise<Map<string, number>> => {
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

type ChainSend = (ndjson: string) => Promise<CorpusIndexIngestOutcome>;

/**
 * One append chain: its requests one after another, as the appender sends
 * them, then the wait until the engine has published all of it. Returns the
 * time the chain was busy sending and the time until everything was
 * searchable.
 */
const runChain = async (
  indexId: string,
  requests: readonly SyntheticRevision[][],
  send: ChainSend,
) => {
  const startedAtMs = SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs();
  // One request in flight, as in an append chain: each after the last answered.
  const sendFrom = async (index: number): Promise<void> => {
    const request = requests.at(index);
    if (request === undefined) {
      return;
    }
    const outcome = await send(request.map(({ ndjson }) => ndjson).join("\n"));
    expect(outcome.type).toBe("committed");
    await sendFrom(index + 1);
  };
  await sendFrom(0);
  const sentMs = SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs() - startedAtMs;
  await waitForEveryShardPublished(indexId);
  const searchableMs =
    SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs() - startedAtMs;
  return { sentMs, searchableMs };
};

const publishedSplits = async (indexId: string): Promise<number> => {
  const counts = await engine.readPublishedSplitCounts({
    includes: (candidate) => candidate === indexId,
    observer: "unobserved",
  });
  if (counts.isErr()) {
    return panic("split listing failed", counts.error);
  }
  return counts.value.at(0)?.publishedSplits ?? 0;
};

describe.skipIf(!runEngineTests)("the engine's queued commit", () => {
  // timeout: the commit window and the wait for publication.
  test(
    "a queued request becomes searchable within two publish delays with no further request",
    async () => {
      const indexId = `queued_visible_${RUN}`;
      await createRawCorpusEngineIndex(indexId, COMMIT_TIMEOUT_SECS);
      const [request] = syntheticChain(1);
      const revisions = (request ?? panic("No request")).map(
        ({ revision }) => revision,
      );
      const sentAtMs = SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs();
      const outcome = await engine.ingestQueuedBatch({
        indexId,
        ndjson: (request ?? []).map(({ ndjson }) => ndjson).join("\n"),
        observer: "unobserved",
      });
      const answeredMs = SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs() - sentAtMs;
      expect(outcome.type).toBe("committed");
      // Accepted, not yet committed: the answer did not wait for the timer.
      expect(answeredMs).toBeLessThan(COMMIT_TIMEOUT_SECS * 1000);
      await waitFor(
        async () => {
          const counts = await exactCounts(indexId, revisions);
          return revisions.every(
            (revision) => counts.get(revision) === PASSAGES_PER_REVISION,
          )
            ? true
            : undefined;
        },
        {
          description: `the queued request into ${indexId} to be searchable`,
          intervalMs: POLL_MS,
          timeoutMs: QUEUED_VISIBILITY_BOUND_MS, // timeout: two publish delays at this commit window
        },
      );
      // Counted from the send, the ingest included.
      expect(
        SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs() - sentAtMs,
      ).toBeLessThan(QUEUED_VISIBILITY_BOUND_MS);
      console.info(
        `queued request: answered in ${Math.round(answeredMs)} ms, searchable in ${Math.round(SYSTEM_CORPUS_INDEX_INGEST_SCHEDULE.nowMs() - sentAtMs)} ms at a ${COMMIT_TIMEOUT_SECS} s commit window`,
      );
    },
    TEST_TIMEOUT_MS,
  );

  // timeout: a waited chain spends one commit window per request.
  test(
    "a queued chain cuts no more splits than a waited one for the same input, and is measured against it",
    async () => {
      const waitedIndex = `queued_baseline_waited_${RUN}`;
      const queuedIndex = `queued_baseline_queued_${RUN}`;
      await createRawCorpusEngineIndex(waitedIndex, COMMIT_TIMEOUT_SECS);
      await createRawCorpusEngineIndex(queuedIndex, COMMIT_TIMEOUT_SECS);
      const waited = await runChain(
        waitedIndex,
        syntheticChain(2),
        async (ndjson) => {
          const outcome = await engine.ingestQueuedBatch({
            indexId: waitedIndex,
            ndjson,
            observer: "unobserved",
          });
          await waitForEveryShardPublished(waitedIndex);
          return outcome;
        },
      );
      const queued = await runChain(
        queuedIndex,
        syntheticChain(3),
        async (ndjson) =>
          await engine.ingestQueuedBatch({
            indexId: queuedIndex,
            ndjson,
            observer: "unobserved",
          }),
      );
      const decisions = CHAIN_REQUESTS * REVISIONS_PER_REQUEST;
      const perSecond = (ms: number) => ((decisions * 1000) / ms).toFixed(1);
      const splits = {
        waited: await publishedSplits(waitedIndex),
        queued: await publishedSplits(queuedIndex),
      };
      console.info(
        `one chain, ${decisions} decisions of ${PASSAGES_PER_REVISION} x 16 KiB in ${CHAIN_REQUESTS} requests at a ${COMMIT_TIMEOUT_SECS} s commit window: ` +
          `waited ${perSecond(waited.sentMs)}/s busy, ${perSecond(waited.searchableMs)}/s to searchable, ${splits.waited} splits; ` +
          `queued ${perSecond(queued.sentMs)}/s busy, ${perSecond(queued.searchableMs)}/s to searchable, ${splits.queued} splits`,
      );
      expect(splits.queued).toBeGreaterThan(0);
      expect(splits.queued).toBeLessThanOrEqual(splits.waited);
      expect(queued.sentMs).toBeLessThan(waited.sentMs);
      for (const [indexId, chain] of [
        [waitedIndex, 2],
        [queuedIndex, 3],
      ] as const) {
        const revisions = syntheticChain(chain).flatMap((request) =>
          request.map(({ revision }) => revision),
        );
        const counts = await exactCounts(indexId, revisions);
        expect(
          revisions.filter(
            (revision) => counts.get(revision) !== PASSAGES_PER_REVISION,
          ),
        ).toEqual([]);
      }
    },
    TEST_TIMEOUT_MS,
  );
});

let pglite: PGlite;
let db: ReturnType<typeof drizzle>;
let nextDocument = 1;
let projectionIndexId = "";

const runInTransaction = async <TResult>(
  operation: (tx: Transaction) => Promise<TResult>,
): Promise<TResult> =>
  await db.transaction(
    async (tx) => await operation(asTestRaw<Transaction>(tx)),
  );

const seedEntities = async (count: number): Promise<string[]> => {
  const rows = Array.from({ length: count }, () => {
    const index = nextDocument;
    nextDocument += 1;
    return {
      id: toSafeId<"legislationDocument">(
        `0198e331-e578-7000-8000-${String(900_000_000_000 + index).padStart(12, "0")}`,
      ),
      sourceId: SOURCE_ID,
      eli: `eli/cz/sb/2017/${index}`,
      title: `Act ${index}`,
      country: "CZE",
      language: "cs",
      documentType: "act",
      status: "current",
      effectiveDate: "2017-01-01",
      versionValidFrom: "2017-01-01",
      versionValidTo: null,
      contentHash: "c".repeat(64),
      textS3Key: `test-corpus/queued/${index}`,
      projectionEpoch: EPOCH,
    };
  });
  await db.insert(legislationDocuments).values(rows);
  const states = rows.map((row) => {
    const descriptor = deriveCorpusIndexProjectionDescriptor(
      MANIFEST,
      legislationProjectionInputFromCanonical({
        documentId: row.id,
        sourceId: row.sourceId,
        jurisdiction: row.country,
        language: row.language,
        documentType: row.documentType,
        contentHash: row.contentHash,
        title: row.title,
        status: row.status,
        effectiveDate: row.effectiveDate,
        versionValidFrom: row.versionValidFrom,
        versionValidTo: row.versionValidTo,
        eli: row.eli,
        sourceDescriptor: null,
        ...EFFECTIVE_CONSOLIDATION,
      }),
    );
    if (descriptor.action !== "upsert") {
      return panic("Seeded legislation row is not projectable");
    }
    return {
      ...TARGET,
      entityId: String(row.id),
      desiredAction: "upsert" as const,
      desiredEpoch: EPOCH,
      desiredFingerprint: descriptor.fingerprint,
      desiredIndexId: descriptor.indexId,
    };
  });
  await db.insert(corpusIndexProjectionStates).values(states);
  projectionIndexId =
    states.at(0)?.desiredIndexId ?? panic("No state was seeded");
  return states.map(({ entityId }) => entityId);
};

/** The database clock moved `aheadMs` forward, for the store's `testNow`. */
const databaseNow = async (aheadMs: number): Promise<Date> => {
  const row = (
    await db.execute<{ ms: number }>(
      sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000 + ${aheadMs})::float8 AS ms`,
    )
  ).rows.at(0);
  return new Date(row?.ms ?? panic("The database returned no clock"));
};

const scopeOf = (entityIds: readonly string[]) =>
  ({
    type: "subjects",
    entityIds: entityIds.map((entityId) =>
      toSafeId<"legislationDocument">(entityId),
    ),
  }) as const;

const appendCycle = async (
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
    ...TARGET,
    scope: scopeOf(entityIds),
    limit: entityIds.length,
    fillWindowMs: 60_000,
    payloadReadConcurrency: 4,
    retryDelayMs: 5000,
    payloadRetryLimit: 3,
    payloadReader: async () => Result.ok(PAYLOAD),
  });

/** A restarted process's drain, with the clock `aheadMs` past the database's. */
const drainAt = async (entityIds: readonly string[], aheadMs: number) =>
  await drainCorpusProjectionProofs({
    runInTransaction,
    client: engine,
    // A log per drain: these drains date readings at a test clock ahead of
    // the engine, and a reading kept across drains would then claim
    // acceptances made after it was actually taken.
    log: createCorpusProjectionPublicationLog(),
    ...TARGET,
    scope: scopeOf(entityIds),
    testNow: await databaseNow(aheadMs),
  });

/**
 * A drain whose clock is `afterMs` past the latest acceptance among the
 * entities' committed revisions, so a probe between barrier and deadline
 * lands there however long the publication wait took.
 */
const drainAfterAcceptance = async (
  entityIds: readonly string[],
  afterMs: number,
) => {
  const row = (
    await db.execute<{ ms: number | null }>(
      sql`SELECT (extract(epoch FROM max(${corpusIndexProjectionIntents.appendCommittedAt})) * 1000 + ${afterMs})::float8 AS ms
        FROM ${corpusIndexProjectionIntents}
        WHERE ${inArray(corpusIndexProjectionIntents.entityId, [...entityIds])}
          AND ${corpusIndexProjectionIntents.status} = 'append_committed'`,
    )
  ).rows.at(0);
  return await drainCorpusProjectionProofs({
    runInTransaction,
    client: engine,
    // A log per drain: these drains date readings at a test clock ahead of
    // the engine, and a reading kept across drains would then claim
    // acceptances made after it was actually taken.
    log: createCorpusProjectionPublicationLog(),
    ...TARGET,
    scope: scopeOf(entityIds),
    testNow: new Date(row?.ms ?? panic("No accepted revision to drain")),
  });
};

const intentsOf = async (entityIds: readonly string[]) =>
  await db
    .select()
    .from(corpusIndexProjectionIntents)
    .where(inArray(corpusIndexProjectionIntents.entityId, [...entityIds]));

const statesOf = async (entityIds: readonly string[]) =>
  await db
    .select()
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.generation, TARGET.generation),
        inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
      ),
    );

/**
 * What readers are given, checked against the engine: each state names an
 * applied revision, and the engine holds exactly that revision's documents,
 * each once.
 */
const expectExactlyOneServedCopy = async (entityIds: readonly string[]) => {
  const intents = await intentsOf(entityIds);
  const states = await statesOf(entityIds);
  const named = states.map(
    ({ appliedRevision }) =>
      appliedRevision ?? panic("An entity has no applied copy"),
  );
  const counts = await exactCounts(projectionIndexId, named);
  for (const state of states) {
    const own = intents.filter(({ entityId }) => entityId === state.entityId);
    const applied = own.filter(({ status }) => status === "applied");
    expect(applied.map(({ id }) => id)).toEqual([
      state.appliedRevision ?? panic("No applied revision"),
    ]);
    const served = applied.at(0) ?? panic("No served copy");
    expect(counts.get(served.id)).toBe(
      served.expectedDocumentCount ?? panic("Applied revision has no count"),
    );
  }
};

describe.skipIf(!runEngineTests)("the queued append path, end to end", () => {
  // timeout: builds the PGlite schema and creates the engine index.
  beforeAll(async () => {
    pglite = await createTestPglite();
    await optOutOfCorpusProjectionSeedingGuard(pglite, {
      reason:
        "Runs the append executor and proof drain against the engine on canonical rows and desired states this suite stands up as fixtures; no desired writer runs here.",
    });
    db = drizzle({ client: pglite });
    await db.insert(corpusIndexGenerations).values({
      ...TARGET,
      cluster: MANIFEST.cluster,
      manifestDigest: corpusIndexManifestDigest(MANIFEST),
      status: "building",
    });
    await db.insert(legislationSources).values({
      id: SOURCE_ID,
      adapterKey: "projection-queued-append-contract",
      name: "Projection queued append contract",
      descriptor: null,
    });
    // The route the seeded rows desire, with a commit window of seconds.
    await seedEntities(1);
    const config = corpusIndexConfigFromManifest(MANIFEST, projectionIndexId);
    const created = await engine.createIndex(
      {
        ...config,
        indexing_settings: {
          ...config.indexing_settings,
          commit_timeout_secs: COMMIT_TIMEOUT_SECS,
        },
      },
      "unobserved",
    );
    if (created.isErr()) {
      throw created.error;
    }
  }, 120_000);

  afterAll(async () => {
    await pglite.close();
  });

  // timeout: an append, the engine's commit window and publication.
  test(
    "an append cycle that stops once the engine accepted converges, by a later drain alone, to exactly one applied copy",
    async () => {
      const entityIds = await seedEntities(24);
      const appended = await appendCycle(entityIds, engine);
      expect(appended).toMatchObject({
        status: "completed",
        accepted: entityIds.length,
      });
      // Nothing more from that process. Before the barrier a drain applies
      // only what the engine's positions prove published, and retires
      // nothing.
      const early = await drainAt(entityIds, 0);
      expect(early).toMatchObject({ retired: 0, censusFailures: [] });
      await waitForEveryShardPublished(projectionIndexId);
      const drained = await drainAt(entityIds, PUBLISH_DELAY_MS + 1000);
      expect(drained).toMatchObject({
        status: "idle",
        retired: 0,
        censusFailures: [],
      });
      expect(early.applied + drained.applied).toBe(entityIds.length);
      await expectExactlyOneServedCopy(entityIds);
      expect((await drainAt(entityIds, PUBLISH_DELAY_MS + 1000)).passes).toBe(
        0,
      );
    },
    TEST_TIMEOUT_MS,
  );

  // timeout: an append, the engine's commit window and publication.
  test(
    "a revision the engine never published is retired once its positions prove it final, and applied once appended again",
    async () => {
      const entityIds = await seedEntities(1);
      // What a lost write-ahead log leaves: an acceptance recorded for
      // documents the engine will never publish.
      const lease =
        (
          await runInTransaction(
            async (tx) =>
              await reserveCorpusProjectionIntentsTx(tx, {
                ...TARGET,
                scope: scopeOf(entityIds),
                limit: 1,
                leaseMs: 5 * 60_000,
              }),
          )
        ).at(0) ?? panic("Expected one projection lease");
      await runInTransaction(
        async (tx) =>
          await startCorpusProjectionAppendTx(tx, {
            intentId: lease.intentId,
            leaseToken: lease.leaseToken,
          }),
      );
      await runInTransaction(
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
      // The engine has published everything written before this reading, so
      // the absent revision is final before its barrier: the positions, not
      // a clock, retire it.
      await waitForEveryShardPublished(projectionIndexId);
      expect(await drainAfterAcceptance(entityIds, 1000)).toMatchObject({
        retired: 1,
        applied: 0,
      });
      const [state] = await statesOf(entityIds);
      expect({
        workStatus: state?.workStatus,
        attempts: state?.failureAttempts,
      }).toEqual({ workStatus: "retry_scheduled", attempts: 0 });

      // The engine holds nothing of it, so its delete settles at once; this
      // generation's readers cannot tell copies apart, so its entity waits
      // for that before it is appended again.
      await seedCorpusProjectionIntentHistory(pglite, async () => {
        await db
          .update(corpusIndexProjectionIntents)
          .set({
            status: "settled",
            cleanupStartedAt: sql`${corpusIndexProjectionIntents.cleanupNotBefore}`,
            deleteOpstamp: 1n,
            deleteTaskCreatedAt: sql`${corpusIndexProjectionIntents.cleanupNotBefore}`,
            settledAt: sql`${corpusIndexProjectionIntents.cleanupNotBefore}`,
          })
          .where(eq(corpusIndexProjectionIntents.id, lease.intentId));
      });
      await db
        .update(corpusIndexProjectionStates)
        .set({ retryNotBefore: new Date(0) })
        .where(inArray(corpusIndexProjectionStates.entityId, entityIds));
      expect(await appendCycle(entityIds, engine)).toMatchObject({
        accepted: 1,
      });
      await waitForEveryShardPublished(projectionIndexId);
      expect(await drainAt(entityIds, PUBLISH_DELAY_MS + 1000)).toMatchObject({
        applied: 1,
      });
      await expectExactlyOneServedCopy(entityIds);
    },
    TEST_TIMEOUT_MS,
  );

  // timeout: an append, the engine's commit window and publication.
  test(
    "a request the engine was given twice counts in excess and is never applied",
    async () => {
      const entityIds = await seedEntities(1);
      const deliveries: CorpusIndexIngestOutcome["type"][] = [];
      const twice: Pick<CorpusIndexClient, "ingestQueuedBatch"> = {
        ingestQueuedBatch: async (input) => {
          const first = await engine.ingestQueuedBatch(input);
          const second = await engine.ingestQueuedBatch(input);
          deliveries.push(first.type, second.type);
          return second;
        },
      };
      expect(await appendCycle(entityIds, twice)).toMatchObject({
        accepted: 1,
      });
      expect(deliveries).toEqual(["committed", "committed"]);
      await waitForEveryShardPublished(projectionIndexId);
      const intent =
        (await intentsOf(entityIds)).at(0) ?? panic("No accepted revision");
      const expected =
        intent.expectedDocumentCount ?? panic("No accepted document count");
      const counts = await exactCounts(projectionIndexId, [intent.id]);
      expect(counts.get(intent.id)).toBe(2 * expected);
      // A count never falls: an excess retires at the first census.
      expect(
        await drainAfterAcceptance(entityIds, PUBLISH_DELAY_MS + 1000),
      ).toMatchObject({
        retired: 1,
        applied: 0,
      });
      const [state] = await statesOf(entityIds);
      expect(state?.appliedRevision).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );
});
