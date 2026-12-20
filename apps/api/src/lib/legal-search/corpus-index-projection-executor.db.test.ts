import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { dbClock } from "@stll/test-kit/db";

import type { Transaction } from "@/api/db/root";
import {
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
} from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE,
  type CorpusIndexIngestOutcome,
} from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import type { CorpusProjectionAppendPacer } from "@/api/lib/legal-search/corpus-index-projection-append-pacer";
import { deriveCorpusIndexProjectionDescriptor } from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { legislationProjectionInputFromCanonical } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  CORPUS_PROJECTION_APPEND_START_MARGIN_MS,
  corpusIndexAppendPublishDelayMs,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import { executeCorpusProjectionAppendCycle } from "@/api/lib/legal-search/corpus-index-projection-executor";
import { drainCorpusProjectionProofs } from "@/api/lib/legal-search/corpus-index-projection-prover";
import { createCorpusProjectionPublicationLog } from "@/api/lib/legal-search/corpus-index-projection-publication";
import { CORPUS_PROJECTION_GENERATION_SCOPE } from "@/api/lib/legal-search/corpus-index-projection-scope";
import { CORPUS_PROJECTION_APPEND_UNKNOWN_ATTEMPT_LIMIT } from "@/api/lib/legal-search/corpus-index-projection-store";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";
import { logger } from "@/api/lib/observability/logger";
import {
  committedIngest,
  ingestOutcomeOf,
} from "@/api/tests/helpers/corpus-index-ingest-outcome";
import { unpacedCorpusProjectionAppendPacer } from "@/api/tests/helpers/corpus-projection-append-pacer";
import { unknownShardPositions } from "@/api/tests/helpers/corpus-projection-publication";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const requestLineCount = (text: string) => {
  let lines = 1;
  for (
    let lf = text.indexOf("\n");
    lf !== -1;
    lf = text.indexOf("\n", lf + 1)
  ) {
    lines += 1;
  }
  return lines;
};

const TARGET = {
  family: "case_law",
  generation: "case_law_v5",
} as const;
const LEGISLATION_TARGET = {
  family: "legislation",
  generation: "legislation_v2",
} as const;
const LEGISLATION_MANIFEST = CORPUS_INDEX_MANIFESTS.legislation_v2;
const LEGISLATION_PUBLISH_DELAY_MS =
  corpusIndexAppendPublishDelayMs(LEGISLATION_MANIFEST);
const SOURCE_ID = "0198e331-e578-7000-8000-0000000000f1";
const EPOCH = 7n;
const documentId = (index: number): string =>
  `0198e331-e578-7000-8000-0000000004${String(index).padStart(2, "0")}`;

const seedLegislation = async (indexes: readonly number[]) => {
  const rows = indexes.map((index) => ({
    id: toSafeId<"legislationDocument">(documentId(index)),
    sourceId: toSafeId<"legislationSource">(SOURCE_ID),
    eli: `eli/cz/sb/2015/${100 + index}`,
    title: `Act ${100 + index}`,
    country: "CZE",
    language: "cs",
    documentType: "act",
    status: "current",
    effectiveDate: "2015-01-01",
    versionValidFrom: "2015-01-01",
    versionValidTo: null,
    contentHash: "a".repeat(64),
    textS3Key: `test-corpus/${index}`,
    projectionEpoch: EPOCH,
  }));
  await db.insert(legislationDocuments).values(rows);
  await db.insert(corpusIndexProjectionStates).values(
    rows.map((row) => {
      const descriptor = deriveCorpusIndexProjectionDescriptor(
        LEGISLATION_MANIFEST,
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
        ...LEGISLATION_TARGET,
        entityId: String(row.id),
        desiredAction: "upsert" as const,
        desiredEpoch: EPOCH,
        desiredFingerprint: descriptor.fingerprint,
        desiredIndexId: descriptor.indexId,
      };
    }),
  );
  return rows.map(({ id }) => id);
};

const projectionStates = async (entityIds: readonly string[]) =>
  await db
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
      appendRequestCap: corpusIndexProjectionStates.appendRequestCap,
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(
          corpusIndexProjectionStates.generation,
          LEGISLATION_TARGET.generation,
        ),
        inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
      ),
    )
    .orderBy(corpusIndexProjectionStates.entityId);

/** How many of `entityIds` a cycle left reserved. */
const reservedIntents = async (entityIds: readonly string[]) =>
  (
    await db
      .select({ id: corpusIndexProjectionIntents.id })
      .from(corpusIndexProjectionIntents)
      .where(
        and(
          inArray(corpusIndexProjectionIntents.entityId, [...entityIds]),
          eq(corpusIndexProjectionIntents.status, "reserved"),
        ),
      )
  ).length;

/** What a census finds of the documents an engine accepted, once it published them. */
type Publication =
  "complete" | "missing" | "partial" | "duplicated" | "unavailable";

const SHARD_ID = "shard-0";

/**
 * The engine as the projection sees it: one ingest shard whose written
 * position an accepted request advances and whose published position only
 * `publish` moves, and the census the proof drain reads the documents back
 * with. A census counts only what the shard published, so the positions and
 * the counts never disagree.
 */
const createLegislationEngine = (publication: Publication = "complete") => {
  const writtenCounts = new Map<string, number>();
  const publishedCounts = new Map<string, number>();
  const shard = { written: 0, published: 0 };
  const readIngestShardPositions: CorpusIndexClient["readIngestShardPositions"] =
    async () => ({
      type: "known",
      positions: {
        published: new Map([[SHARD_ID, shard.published]]),
        written: new Map([[SHARD_ID, shard.written]]),
      },
    });
  return {
    /** The drains of one scenario keep their readings in one log. */
    log: createCorpusProjectionPublicationLog(),
    accept: (ndjson: string) => {
      for (const line of ndjson.split("\n")) {
        const { projection_revision } = JSON.parse(line);
        if (typeof projection_revision !== "string") {
          panic("Accepted document has no revision");
        }
        shard.written += 1;
        writtenCounts.set(
          projection_revision,
          (writtenCounts.get(projection_revision) ?? 0) + 1,
        );
      }
    },
    /** Publish everything written so far; a missing publication loses it. */
    publish: () => {
      shard.published = shard.written;
      if (publication !== "missing") {
        for (const [revision, count] of writtenCounts) {
          publishedCounts.set(revision, count);
        }
      }
      writtenCounts.clear();
    },
    client: {
      readIngestShardPositions,
      aggregate: async ({ query }: { indexId: string; query: string }) => {
        if (publication === "unavailable") {
          return Result.err(
            new CorpusIndexError({
              message: "search unavailable",
              status: 503,
            }),
          );
        }
        const counted = (count: number) => {
          switch (publication) {
            case "partial":
              return count - 1;
            case "duplicated":
              return count + 1;
            case "complete":
            case "missing":
              return count;
            default:
              publication satisfies never;
              return panic(`Unhandled publication: ${String(publication)}`);
          }
        };
        return Result.ok({
          projection_revisions: {
            buckets: Array.from(publishedCounts, ([key, count]) => ({
              key,
              doc_count: counted(count),
            })).filter(
              ({ key, doc_count }) =>
                query.includes(`"${key}"`) && doc_count > 0,
            ),
            doc_count_error_upper_bound: 0,
            sum_other_doc_count: 0,
          },
        });
      },
    },
  };
};

type LegislationEngine = ReturnType<typeof createLegislationEngine>;

type LegislationCycleOptions = {
  entityIds: readonly SafeId<"legislationDocument">[];
  text: string;
  engine?: LegislationEngine;
  pacer?: CorpusProjectionAppendPacer;
};

/** A cycle against an engine that answers each request with `answer`. */
const runLegislationCycleAnswering = async ({
  entityIds,
  text,
  answer,
  engine = createLegislationEngine(),
  pacer = unpacedCorpusProjectionAppendPacer(),
}: LegislationCycleOptions & {
  answer: (
    indexId: string,
    ndjson: string,
  ) => Promise<CorpusIndexIngestOutcome>;
}) =>
  await executeCorpusProjectionAppendCycle({
    runInTransaction,
    client: {
      ingestQueuedBatch: async ({ indexId, ndjson }) => {
        const outcome = await answer(indexId, ndjson);
        if (outcome.type === "committed") {
          engine.accept(ndjson);
        }
        return outcome;
      },
    },
    pacer,
    ...LEGISLATION_TARGET,
    scope: { type: "subjects", entityIds },
    limit: entityIds.length,
    fillWindowMs: 600_000,
    payloadReadConcurrency: 2,
    retryDelayMs: 5000,
    payloadRetryLimit: 3,
    payloadReader: async () =>
      Result.ok({ text, ast: null, storedAst: { type: "absent" } as const }),
  });

/** The database clock `offsetMs` ahead, as the proof drain's test clock. */
const databaseNowPlus = async (offsetMs: number) => {
  const row = (
    await db.execute<{ ms: number }>(
      sql`SELECT (extract(epoch FROM ${dbClock.fromNow(offsetMs)}) * 1000)::float8 AS ms`,
    )
  ).rows.at(0);
  return new Date(row?.ms ?? panic("The database returned no clock"));
};

/** Past the barrier of every acceptance recorded so far. */
const PAST_BARRIER_MS = LEGISLATION_PUBLISH_DELAY_MS + 1000;
/** Far past every barrier: a week, many publish delays later. */
const LONG_PAST_BARRIER_MS = 7 * 24 * 60 * 60_000;

/**
 * One proof drain over `entityIds` at the database clock `offsetMs` ahead,
 * reading the engine's shard positions unless `positions` stands in for them.
 */
const drainLegislationProofs = async ({
  engine,
  entityIds,
  offsetMs,
  positions = engine.client.readIngestShardPositions,
}: {
  engine: LegislationEngine;
  entityIds: readonly SafeId<"legislationDocument">[];
  offsetMs: number;
  positions?: CorpusIndexClient["readIngestShardPositions"];
}) =>
  await drainCorpusProjectionProofs({
    runInTransaction,
    client: { ...engine.client, readIngestShardPositions: positions },
    log: engine.log,
    ...LEGISLATION_TARGET,
    scope: { type: "subjects", entityIds },
    testNow: await databaseNowPlus(offsetMs),
  });

const intentStatuses = async (entityIds: readonly string[]) =>
  (
    await db
      .select({ status: corpusIndexProjectionIntents.status })
      .from(corpusIndexProjectionIntents)
      .where(inArray(corpusIndexProjectionIntents.entityId, [...entityIds]))
  ).map(({ status }) => status);

/** A cycle against an engine that commits or fails each request. */
const runLegislationCycle = async ({
  ingest,
  ...options
}: LegislationCycleOptions & {
  ingest: (
    indexId: string,
    ndjson: string,
  ) => Promise<Result<void, CorpusIndexError>>;
}) =>
  await runLegislationCycleAnswering({
    ...options,
    answer: async (indexId, ndjson) =>
      ingestOutcomeOf(await ingest(indexId, ndjson)),
  });

const makeRetryDue = async (entityIds: readonly string[]) => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1937007986, 1)`);
    await tx
      .update(corpusIndexGenerations)
      .set({ status: "retiring" })
      .where(
        eq(corpusIndexGenerations.generation, LEGISLATION_TARGET.generation),
      );
    await tx
      .delete(corpusIndexProjectionIntents)
      .where(inArray(corpusIndexProjectionIntents.entityId, [...entityIds]));
    await tx
      .update(corpusIndexGenerations)
      .set({ status: "building" })
      .where(
        eq(corpusIndexGenerations.generation, LEGISLATION_TARGET.generation),
      );
  });
  await db
    .update(corpusIndexProjectionStates)
    .set({ retryNotBefore: new Date(0) })
    .where(inArray(corpusIndexProjectionStates.entityId, [...entityIds]));
};

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const runInTransaction = async <TResult>(
  operation: (tx: Transaction) => Promise<TResult>,
): Promise<TResult> =>
  await db.transaction(async (tx) => await operation(testTransaction(tx)));

const unusedIngest = async () =>
  panic("An idle projection cycle must not reach the engine");

const runCycle = async () =>
  await executeCorpusProjectionAppendCycle({
    runInTransaction,
    client: { ingestQueuedBatch: unusedIngest },
    pacer: unpacedCorpusProjectionAppendPacer(),
    family: TARGET.family,
    generation: TARGET.generation,
    scope: CORPUS_PROJECTION_GENERATION_SCOPE,
    limit: 8,
    fillWindowMs: 60_000,
    payloadReadConcurrency: 4,
    retryDelayMs: 5000,
    payloadRetryLimit: 3,
  });

beforeAll(async () => {
  client = await createTestPglite();
  await optOutOfCorpusProjectionSeedingGuard(client, {
    reason:
      "Exercises the projection store, executor and serving pipeline on canonical rows and desired states this suite stands up as fixtures; no desired writer runs here, and the writer suites keep the guard.",
  });
  db = drizzle({ client });
  await db.insert(corpusIndexGenerations).values({
    ...TARGET,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
  await db.insert(corpusIndexGenerations).values({
    ...LEGISLATION_TARGET,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(LEGISLATION_MANIFEST),
    status: "building",
  });
  await db.insert(legislationSources).values({
    id: toSafeId<"legislationSource">(SOURCE_ID),
    adapterKey: "projection-test",
    name: "Projection test",
    descriptor: null,
  });
});

afterAll(async () => {
  await client.close();
});

test("every cycle reports one timing per phase", async () => {
  const result = await runCycle();

  expect(result.status).toBe("idle");
  expect(result.requestCount).toBe(0);
  // The caller logs these, so a phase that stops being measured has to
  // fail here rather than quietly report zero forever.
  expect(result.timing).toEqual({
    reservationMs: expect.any(Number),
    materialReadMs: 0,
    payloadLoadMs: 0,
    documentBuildMs: 0,
    paceMs: 0,
    ingestMs: 0,
    storeCommitMs: 0,
  });
  expect(result.timing.reservationMs).toBeGreaterThanOrEqual(0);
});

test("repeated 413 cycles park only the rejected revision after its healthy batch mate succeeds", async () => {
  const entityIds = await seedLegislation([1, 2]);
  const failingEntity =
    entityIds.at(0) ?? panic("Expected failing legislation entity");
  const healthyEntity =
    entityIds.at(1) ?? panic("Expected healthy legislation entity");
  const requestSizes: number[] = [];
  const engine = createLegislationEngine();
  const warn = spyOn(logger, "warn");
  const ingest = async (_indexId: string, ndjson: string) => {
    const size = requestLineCount(ndjson);
    requestSizes.push(size);
    if (ndjson.includes(failingEntity)) {
      return Result.err(
        new CorpusIndexError({
          message: "request rejected",
          status: 413,
          rejection: "definite",
        }),
      );
    }
    return Result.ok(undefined);
  };
  try {
    const first = await runLegislationCycle({
      entityIds,
      text: "Small act text.",
      ingest,
    });
    expect(first.status).toBe("append_unknown");
    expect(first.requestCount).toBe(1);
    expect(requestSizes).toEqual([2]);
    expect(await projectionStates(entityIds)).toEqual(
      entityIds.map((entityId) => ({
        entityId,
        workStatus: "retry_scheduled",
        failureAttempts: 0,
        lastFailureKind: "append_rejected",
        appendRequestCap: 1,
      })),
    );

    await makeRetryDue(entityIds);
    const second = await runLegislationCycle({
      entityIds,
      text: "Small act text.",
      ingest,
    });
    expect(second.status).toBe("append_unknown");
    expect(second.requestCount).toBe(1);
    expect(second.cancelled).toBe(1);
    expect(requestSizes).toEqual([2, 1]);
    expect(await projectionStates(entityIds)).toEqual([
      {
        entityId: failingEntity,
        workStatus: "retry_scheduled",
        failureAttempts: 1,
        lastFailureKind: "append_rejected",
        appendRequestCap: 1,
      },
      {
        entityId: healthyEntity,
        workStatus: "retry_scheduled",
        failureAttempts: 0,
        lastFailureKind: "append_rejected",
        appendRequestCap: 1,
      },
    ]);

    await makeRetryDue([healthyEntity]);
    const third = await runLegislationCycle({
      entityIds,
      text: "Small act text.",
      ingest,
      engine,
    });
    expect(third.status).toBe("completed");
    expect(third.accepted).toBe(1);
    expect(third.requestCount).toBe(1);
    expect(requestSizes).toEqual([2, 1, 1]);
    expect(await intentStatuses([healthyEntity])).toEqual(["append_committed"]);
    engine.publish();
    const proved = await drainLegislationProofs({
      engine,
      entityIds: [healthyEntity],
      offsetMs: PAST_BARRIER_MS,
    });
    expect(proved).toMatchObject({ claimed: 1, applied: 1 });
    expect(await projectionStates([healthyEntity])).toEqual([
      {
        entityId: healthyEntity,
        workStatus: "eligible",
        failureAttempts: 0,
        lastFailureKind: null,
        appendRequestCap: 512,
      },
    ]);

    await makeRetryDue([failingEntity]);
    const fourth = await runLegislationCycle({
      entityIds,
      text: "Small act text.",
      ingest,
    });
    expect(fourth.status).toBe("append_blocked");
    expect(fourth.blocked).toBe(1);
    expect(fourth.requestCount).toBe(1);
    expect(requestSizes).toEqual([2, 1, 1, 1]);
    expect(await projectionStates(entityIds)).toEqual([
      {
        entityId: failingEntity,
        workStatus: "blocked",
        failureAttempts: 2,
        lastFailureKind: "append_rejected",
        appendRequestCap: 1,
      },
      {
        entityId: healthyEntity,
        workStatus: "eligible",
        failureAttempts: 0,
        lastFailureKind: null,
        appendRequestCap: 512,
      },
    ]);
    expect(warn).toHaveBeenCalledWith(
      "corpus_projection.append_blocked",
      expect.objectContaining({
        entity: failingEntity,
        kind: "append_rejected",
        attempts: 2,
      }),
    );
  } finally {
    warn.mockRestore();
  }
});

test("a persistent 500 on one revision is charged until it parks", async () => {
  const entityIds = await seedLegislation([11]);
  const ingest = async () =>
    Result.err(new CorpusIndexError({ message: "ingest failed", status: 500 }));

  for (
    let attempt = 1;
    attempt <= CORPUS_PROJECTION_APPEND_UNKNOWN_ATTEMPT_LIMIT;
    attempt += 1
  ) {
    if (attempt > 1) {
      await makeRetryDue(entityIds);
    }
    const result = await runLegislationCycle({
      entityIds,
      text: "Small act text.",
      ingest,
    });
    const parked = attempt === CORPUS_PROJECTION_APPEND_UNKNOWN_ATTEMPT_LIMIT;
    expect(result.status).toBe(parked ? "append_blocked" : "append_unknown");
    expect(result.requestCount).toBe(1);
    expect(result.blocked).toBe(parked ? 1 : 0);
    expect(await projectionStates(entityIds)).toEqual([
      {
        entityId:
          entityIds.at(0) ?? panic("Expected seeded legislation entity"),
        workStatus: parked ? "blocked" : "retry_scheduled",
        failureAttempts: attempt,
        lastFailureKind: "append_unknown",
        appendRequestCap: 512,
      },
    ]);
  }
});

test("an unknown two-revision outcome does not charge either batch mate", async () => {
  const entityIds = await seedLegislation([7, 8]);
  const requestSizes: number[] = [];
  const ingest = async (_indexId: string, ndjson: string) => {
    requestSizes.push(requestLineCount(ndjson));
    return Result.err(new CorpusIndexError({ message: "partial receipt" }));
  };
  const first = await runLegislationCycle({
    entityIds,
    text: "Small act text.",
    ingest,
  });
  expect(first.status).toBe("append_unknown");
  expect(requestSizes).toEqual([2]);
  expect(
    (await projectionStates(entityIds)).map(
      ({ failureAttempts, appendRequestCap }) => ({
        failureAttempts,
        appendRequestCap,
      }),
    ),
  ).toEqual([
    { failureAttempts: 0, appendRequestCap: 1 },
    { failureAttempts: 0, appendRequestCap: 1 },
  ]);

  await makeRetryDue(entityIds);
  const second = await runLegislationCycle({
    entityIds,
    text: "Small act text.",
    ingest,
  });
  expect(second.requestCount).toBe(1);
  expect(requestSizes).toEqual([2, 1]);
  expect(
    (await projectionStates(entityIds)).map(
      ({ failureAttempts }) => failureAttempts,
    ),
  ).toEqual([1, 0]);
  // The revision behind the failed request was handed back, not left to
  // expire.
  expect(await reservedIntents(entityIds)).toBe(0);
});

test.each([
  ["404", 3, { status: 404 }],
  ["503", 4, { status: 503 }],
  ["connection", 5, { cause: new Error("connection unavailable") }],
] as const)(
  "an engine %s stops the cycle without charging a revision",
  async (_kind, index, errorOptions) => {
    const entityIds = await seedLegislation([index]);
    const result = await runLegislationCycle({
      entityIds,
      text: "Small act text.",
      ingest: async () =>
        Result.err(
          new CorpusIndexError({
            message: "engine unavailable",
            ...errorOptions,
          }),
        ),
    });
    expect(result.status).toBe("engine_unavailable");
    expect(result.cycleRetryDelayMs).toBeGreaterThan(0);
    expect(result.requestCount).toBe(1);
    expect(await projectionStates(entityIds)).toEqual([
      {
        entityId:
          entityIds.at(0) ?? panic("Expected seeded legislation entity"),
        workStatus: "retry_scheduled",
        failureAttempts: 0,
        lastFailureKind: "append_unknown",
        appendRequestCap: 512,
      },
    ]);
  },
);

test("a request refused past its retry budget stops the cycle as a transient failure and leaves its revisions to cleanup", async () => {
  const entityIds = await seedLegislation([12, 13]);
  const result = await runLegislationCycleAnswering({
    entityIds,
    text: "Small act text.",
    answer: async () => ({
      type: "refused",
      reason: "no_shards_available",
      status: 503,
      message: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE,
      refusals: 6,
    }),
  });
  expect(result.status).toBe("engine_unavailable");
  expect(result.cycleRetryDelayMs).toBeGreaterThan(0);
  expect(result.accepted).toBe(0);
  expect(
    (await projectionStates(entityIds)).map(
      ({ workStatus, failureAttempts, lastFailureKind }) => ({
        workStatus,
        failureAttempts,
        lastFailureKind,
      }),
    ),
  ).toEqual(
    entityIds.map(() => ({
      workStatus: "retry_scheduled",
      failureAttempts: 0,
      lastFailureKind: "append_transient",
    })),
  );
  // Still assumed written: each revision waits for an exact delete.
  expect(
    (
      await db
        .select({ status: corpusIndexProjectionIntents.status })
        .from(corpusIndexProjectionIntents)
        .where(inArray(corpusIndexProjectionIntents.entityId, [...entityIds]))
    ).map(({ status }) => status),
  ).toEqual(entityIds.map(() => "cleanup_pending"));
});

test("a request committed after refusals records its revisions accepted for the drain to apply and reports the refusals it waited out", async () => {
  const entityIds = await seedLegislation([14, 15]);
  const engine = createLegislationEngine();
  const info = spyOn(logger, "info");
  let retried: unknown[][];
  let result: Awaited<ReturnType<typeof runLegislationCycleAnswering>>;
  try {
    result = await runLegislationCycleAnswering({
      entityIds,
      text: "Small act text.",
      answer: async () => ({ type: "committed", refusals: 3 }),
      engine,
    });
    // Read before the restore, which clears the recorded calls.
    retried = info.mock.calls.filter(
      ([event]) => event === "corpus_projection.engine_refusals_retried",
    );
  } finally {
    info.mockRestore();
  }
  expect(retried).toEqual([
    [
      "corpus_projection.engine_refusals_retried",
      { indexId: expect.any(String), documents: 2, refusals: 3 },
    ],
  ]);
  expect(result.status).toBe("completed");
  expect(result.accepted).toBe(2);
  expect(result.unknownCleanupPending).toBe(0);
  expect(await intentStatuses(entityIds)).toEqual(
    entityIds.map(() => "append_committed"),
  );

  engine.publish();
  const proved = await drainLegislationProofs({
    engine,
    entityIds,
    offsetMs: PAST_BARRIER_MS,
  });
  expect(proved).toMatchObject({ claimed: 2, applied: 2 });
  expect(await intentStatuses(entityIds)).toEqual(
    entityIds.map(() => "applied"),
  );
});

describe("pacing", () => {
  test("a request waits for its turn before it starts, and the turn is reported", async () => {
    const entityIds = await seedLegislation([70, 71]);
    const turns: number[] = [];
    const result = await runLegislationCycleAnswering({
      entityIds,
      text: "A paced act.",
      answer: async () => committedIngest(),
      pacer: {
        pace: async ({ maxWaitMs }) => {
          turns.push(maxWaitMs);
          return { type: "paced", waitedMs: 1234 };
        },
        bookedForMs: () => 0,
      },
    });
    expect(result).toMatchObject({ accepted: 2, requestCount: 1 });
    expect(result.timing.paceMs).toBe(1234);
    // The turn may use the lease up to the start margin and the start
    // transaction's allowance: at a 600 s fill window, close to 620 s.
    expect(turns).toHaveLength(1);
    const [maxWaitMs] = turns;
    expect(maxWaitMs).toBeGreaterThan(600_000);
    expect(maxWaitMs).toBeLessThanOrEqual(
      725_000 - CORPUS_PROJECTION_APPEND_START_MARGIN_MS,
    );
  });

  test("a turn past the lease starts nothing and hands every reservation back", async () => {
    const entityIds = await seedLegislation([72, 73]);
    let sent = 0;
    const result = await runLegislationCycleAnswering({
      entityIds,
      text: "An act paced out of its lease.",
      answer: async () => {
        sent += 1;
        return committedIngest();
      },
      pacer: {
        pace: async ({ maxWaitMs }) => ({
          type: "deadline",
          waitMs: maxWaitMs + 1,
        }),
        bookedForMs: () => 0,
      },
    });
    expect(sent).toBe(0);
    expect(result).toMatchObject({
      status: "completed",
      accepted: 0,
      requestCount: 0,
      cancelled: 2,
    });
    expect(await intentStatuses(entityIds)).toEqual(["cancelled", "cancelled"]);
  });

  test("a pacer booked past the fill window reserves nothing and says when it could", async () => {
    const entityIds = await seedLegislation([74, 75]);
    const asked: (string | null)[] = [];
    const result = await runLegislationCycleAnswering({
      entityIds,
      text: "An act behind a full pacer.",
      answer: async () => panic("A paced cycle must not reach the engine"),
      pacer: {
        pace: async () => panic("A paced cycle must not take a turn"),
        bookedForMs: (indexId) => {
          asked.push(indexId);
          return 600_000 + 4321;
        },
      },
    });
    expect(asked).toEqual([null]);
    expect(result).toMatchObject({
      status: "paced",
      cycleRetryDelayMs: 4321,
      reserved: 0,
      requestCount: 0,
    });
    // Nothing was reserved, so nothing waits on a lease.
    expect(await intentStatuses(entityIds)).toEqual([]);
  });
});

test("an engine fault leaves later requests unattempted", async () => {
  const entityIds = await seedLegislation([9, 10]);
  const result = await runLegislationCycle({
    entityIds,
    text: "A".repeat(5 * 1024 * 1024),
    ingest: async () =>
      Result.err(
        new CorpusIndexError({ message: "index unavailable", status: 404 }),
      ),
  });
  expect(result.status).toBe("engine_unavailable");
  expect(result.requestCount).toBe(1);
  expect(result.cancelled).toBe(1);
  expect(await reservedIntents(entityIds)).toBe(0);
  expect(
    (await projectionStates(entityIds)).map(
      ({ failureAttempts }) => failureAttempts,
    ),
  ).toEqual([0, 0]);
});

test("an act above the absolute ceiling parks with a counted outcome and an event", async () => {
  const entityIds = await seedLegislation([6]);
  const warn = spyOn(logger, "warn");
  const text = "A".repeat(129 * 1024 * 1024);
  try {
    const result = await runLegislationCycle({
      entityIds,
      text,
      ingest: async () => panic("An over-cap revision must not reach ingest"),
    });
    expect(result.status).toBe("append_blocked");
    expect(result.blocked).toBe(1);
    expect(result.requestCount).toBe(0);
    const [state] = await projectionStates(entityIds);
    expect(state?.workStatus).toBe("blocked");
    expect(state?.failureAttempts).toBe(1);
    expect(warn).toHaveBeenCalledWith(
      "corpus_projection.append_blocked",
      expect.objectContaining({
        entity: entityIds.at(0) ?? panic("Expected seeded legislation entity"),
        kind: "revision_too_large",
        attempts: 1,
      }),
    );
  } finally {
    warn.mockRestore();
  }
}, 120_000);

test("a cycle reports the acts it wrote in several documents", async () => {
  const entityIds = await seedLegislation([66]);
  const result = await runLegislationCycle({
    entityIds,
    text: "An act with searchable passages.\n\n".repeat(400_000),
    ingest: async () => await Promise.resolve(Result.ok(undefined)),
  });
  expect(result.accepted).toBe(1);
  expect(result.legislationCuts).toEqual({ text: 1, stems: 0 });
});

/** Every applied column of the entities' states, none of which a test may see set. */
const expectNothingApplied = async (
  entityIds: readonly SafeId<"legislationDocument">[],
) => {
  const states = await db
    .select()
    .from(corpusIndexProjectionStates)
    .where(inArray(corpusIndexProjectionStates.entityId, [...entityIds]));
  expect(states).toHaveLength(entityIds.length);
  for (const state of states) {
    expect(state.appliedAction).toBeNull();
    expect(state.appliedEpoch).toBeNull();
    expect(state.appliedRevision).toBeNull();
    expect(state.appliedFingerprint).toBeNull();
    expect(state.appliedIndexId).toBeNull();
    expect(state.appliedAt).toBeNull();
  }
};

test.each([
  ["missing", 80, "inexact"],
  ["partial", 82, "inexact"],
  ["duplicated", 86, "excess"],
  ["unavailable", 84, "census_failed"],
] as const)(
  "an accepted request whose publication is %s never records applied progress",
  async (publication, index, census) => {
    const entityIds = await seedLegislation([index, index + 1]);
    const engine = createLegislationEngine(publication);
    let requests = 0;
    const result = await runLegislationCycle({
      entityIds,
      text: "An act with searchable passages.\n\n".repeat(200),
      ingest: async () => {
        requests += 1;
        return Result.ok(undefined);
      },
      engine,
    });
    // The acceptance is recorded and the chain goes on: nothing is decided
    // until a census after the barrier or after the engine published it.
    expect(requests).toBeGreaterThan(0);
    expect(result.status).toBe("completed");
    expect(result.accepted).toBe(2);
    expect(result.unknownCleanupPending).toBe(0);
    expect(await intentStatuses(entityIds)).toEqual(
      entityIds.map(() => "append_committed"),
    );
    await expectNothingApplied(entityIds);

    // The engine has not published yet: however late the census looks, an
    // absent revision may still be on its way, so no clock retires it.
    for (const offsetMs of [PAST_BARRIER_MS, LONG_PAST_BARRIER_MS]) {
      expect(
        await drainLegislationProofs({ engine, entityIds, offsetMs }),
      ).toMatchObject(
        census === "census_failed"
          ? {
              claimed: 0,
              applied: 0,
              waiting: 0,
              retired: 0,
              censusFailures: [
                { indexId: expect.any(String), claimed: entityIds.length },
              ],
            }
          : {
              claimed: 2,
              applied: 0,
              waiting: 2,
              retired: 0,
              censusFailures: [],
              publicationUnknown: [],
            },
      );
    }
    expect(await intentStatuses(entityIds)).toEqual(
      entityIds.map(() => "append_committed"),
    );

    engine.publish();
    switch (census) {
      case "inexact":
        // The engine published past the revisions and still counts them
        // inexactly: they will never be exact. The engine lost the documents,
        // which charges no revision.
        expect(
          await drainLegislationProofs({
            engine,
            entityIds,
            offsetMs: PAST_BARRIER_MS,
          }),
        ).toMatchObject({
          claimed: 2,
          applied: 0,
          waiting: 0,
          retired: 2,
          censusFailures: [],
        });
        break;
      case "excess":
        // A count above what was written never falls back, so it retires at
        // once, even with no evidence of publication at all.
        expect(
          await drainLegislationProofs({
            engine,
            entityIds,
            offsetMs: PAST_BARRIER_MS,
            positions: unknownShardPositions,
          }),
        ).toMatchObject({
          claimed: 2,
          applied: 0,
          waiting: 0,
          retired: 2,
          censusFailures: [],
          publicationUnknown: [expect.any(String)],
        });
        break;
      case "census_failed":
        // A census that does not answer decides nothing, even once the
        // engine's positions prove the revisions final.
        expect(
          await drainLegislationProofs({
            engine,
            entityIds,
            offsetMs: PAST_BARRIER_MS,
          }),
        ).toMatchObject({
          claimed: 0,
          applied: 0,
          waiting: 0,
          retired: 0,
          censusFailures: [
            { indexId: expect.any(String), claimed: entityIds.length },
          ],
        });
        expect(await intentStatuses(entityIds)).toEqual(
          entityIds.map(() => "append_committed"),
        );
        break;
      default:
        census satisfies never;
        panic(`Unhandled census: ${String(census)}`);
    }
    if (census !== "census_failed") {
      expect(await intentStatuses(entityIds)).toEqual(
        entityIds.map(() => "cleanup_pending"),
      );
      expect(await projectionStates(entityIds)).toEqual(
        entityIds.map((entityId) => ({
          entityId,
          workStatus: "retry_scheduled",
          failureAttempts: 0,
          lastFailureKind: "append_unknown",
          appendRequestCap: 512,
        })),
      );
    }
    await expectNothingApplied(entityIds);
  },
);

test("a serving generation applies an accepted batch whole, and only once the engine published it", async () => {
  const entityIds = await seedLegislation([90, 91]);
  await db
    .update(corpusIndexGenerations)
    .set({ status: "serving" })
    .where(
      eq(corpusIndexGenerations.generation, LEGISLATION_TARGET.generation),
    );
  try {
    const engine = createLegislationEngine();
    const result = await runLegislationCycle({
      entityIds,
      text: "A published act.",
      ingest: async () => Result.ok(undefined),
      engine,
    });
    expect(result.status).toBe("completed");
    expect(result.accepted).toBe(2);

    // Before the barrier, with nothing published, no census looks.
    expect(
      await drainLegislationProofs({ engine, entityIds, offsetMs: 0 }),
    ).toMatchObject({ claimed: 0, applied: 0 });
    // Past it, the census finds nothing published yet, and waits.
    expect(
      await drainLegislationProofs({
        engine,
        entityIds,
        offsetMs: PAST_BARRIER_MS,
      }),
    ).toMatchObject({ claimed: 2, applied: 0, waiting: 2 });
    await expectNothingApplied(entityIds);

    engine.publish();
    expect(
      await drainLegislationProofs({
        engine,
        entityIds,
        offsetMs: PAST_BARRIER_MS,
      }),
    ).toMatchObject({ claimed: 2, applied: 2 });
    const intents = await db
      .select({
        entityId: corpusIndexProjectionIntents.entityId,
        id: corpusIndexProjectionIntents.id,
      })
      .from(corpusIndexProjectionIntents)
      .where(inArray(corpusIndexProjectionIntents.entityId, [...entityIds]))
      .orderBy(corpusIndexProjectionIntents.entityId);
    expect(
      await db
        .select({
          entityId: corpusIndexProjectionStates.entityId,
          appliedAction: corpusIndexProjectionStates.appliedAction,
          appliedRevision: corpusIndexProjectionStates.appliedRevision,
        })
        .from(corpusIndexProjectionStates)
        .where(inArray(corpusIndexProjectionStates.entityId, [...entityIds]))
        .orderBy(corpusIndexProjectionStates.entityId),
    ).toEqual(
      intents.map(({ entityId, id }) => ({
        entityId,
        appliedAction: "upsert",
        appliedRevision: id,
      })),
    );
  } finally {
    await db
      .update(corpusIndexGenerations)
      .set({ status: "building" })
      .where(
        eq(corpusIndexGenerations.generation, LEGISLATION_TARGET.generation),
      );
  }
});
