import { panic, Result, TaggedError } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { dbClock } from "@stll/test-kit/db";
import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import {
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { corpusProjectionAppendHold } from "@/api/lib/db/aggregate-lock/corpus-projection";
import {
  type CorpusIndexClient,
  type CorpusIndexDeleteSettlement,
  CorpusIndexError,
} from "@/api/lib/legal-search/corpus-index-client";
import { corpusIndexMaturationPeriodMs } from "@/api/lib/legal-search/corpus-index-config";
import type { CorpusIndexIngestOutcome } from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
  corpusIndexRevisionRetrieval,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  claimCorpusProjectionCleanupSettlementTx,
  claimCorpusProjectionCleanupTx,
  CorpusProjectionCleanupSettlementProof,
  recordCorpusProjectionDeleteTx,
  recoverExpiredCorpusProjectionIntentsTx,
  reissueCorpusProjectionCleanupTx,
  releaseCorpusProjectionCleanupSettlementTx,
  settleCorpusProjectionCleanupTx,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import {
  CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES,
  CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL,
} from "@/api/lib/legal-search/corpus-index-projection-contract";
import { coalescedCorpusProjectionDeleteBatch } from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import { deriveCorpusIndexProjectionDescriptor } from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { legislationProjectionInputFromCanonical } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  corpusIndexAppendPublishDelayMs,
  proveCorpusProjectionRevisionsPresent,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import { advanceCorpusProjectionErasuresTx } from "@/api/lib/legal-search/corpus-index-projection-erasure-store";
import { executeCorpusProjectionAppendCycle } from "@/api/lib/legal-search/corpus-index-projection-executor";
import {
  CORPUS_PROJECTION_PROOF_CYCLE_MAX_REVISIONS,
  drainCorpusProjectionProofs,
  executeCorpusProjectionProofCycle,
} from "@/api/lib/legal-search/corpus-index-projection-prover";
import {
  CORPUS_PROJECTION_PUBLICATION_UNOBSERVED,
  type CorpusProjectionPublication,
  type CorpusProjectionPublicationLog,
  createCorpusProjectionPublicationLog,
  observeCorpusProjectionPublication,
} from "@/api/lib/legal-search/corpus-index-projection-publication";
import { corpusProjectionReplacementGapBoundMs } from "@/api/lib/legal-search/corpus-index-projection-publish-fence";
import {
  type AcceptedCorpusProjectionAppendProof,
  proveAcceptedCorpusProjectionAppendsTx,
  readCorpusProjectionRouteBacklogTx,
  recordAcceptedCorpusProjectionAppendsTx,
  reserveCorpusProjectionIntentsTx,
  startCorpusProjectionAppendTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import {
  legislationCorpusAppliedRevision,
  servedLegislationCorpusProjection,
} from "@/api/lib/legal-search/legislation-corpus-projection";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";
import { committedIngest } from "@/api/tests/helpers/corpus-index-ingest-outcome";
import { unpacedCorpusProjectionAppendPacer } from "@/api/tests/helpers/corpus-projection-append-pacer";
import { travelCorpusProjectionClock } from "@/api/tests/helpers/corpus-projection-lifecycle-guard-off";
import {
  caughtUpShardPositions,
  laggingShardPositions,
  proofTimingAt,
  unknownShardPositions,
} from "@/api/tests/helpers/corpus-projection-publication";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

type ModelledGeneration = "legislation_v2" | "legislation_v4";

type ProjectionModelOptions = {
  generation: ModelledGeneration;
  /** The model's projection loop turns this often, on its virtual clock. */
  loopTurnMs: number;
};

/** One generation under the model, with the waits its manifest gives it. */
const projectionModel = ({
  generation,
  loopTurnMs,
}: ProjectionModelOptions) => {
  const manifest = CORPUS_INDEX_MANIFESTS[generation];
  // The longest an entity that had a readable copy may stay unreadable while
  // the loop turns, where its copy has to go before its replacement.
  const gapBoundMs = corpusProjectionReplacementGapBoundMs(
    manifest,
    loopTurnMs,
  );
  return {
    target: { family: "legislation", generation },
    manifest,
    retrieval: corpusIndexRevisionRetrieval(manifest),
    // One commit window plus margin: the barrier after acceptance.
    publishDelayMs: corpusIndexAppendPublishDelayMs(manifest),
    // How long a split waits before the engine applies deletes to it.
    maturationMs: corpusIndexMaturationPeriodMs(
      manifest.engine.indexConfig.indexing_settings.merge_policy
        .maturation_period,
    ),
    loopTurnMs,
    gapBoundMs,
    // Enough turns for every gap to close, with two to spare.
    drainTurns: Math.ceil(gapBoundMs / loopTurnMs) + 2,
  } as const;
};

type ProjectionModel = ReturnType<typeof projectionModel>;

/** Hits do not carry their revision: one copy at a time. */
const QUERY_ONLY_MODEL = projectionModel({
  generation: "legislation_v2",
  loopTurnMs: 30 * 60_000,
});
/** Hits carry their revision: a replacement stands beside the named copy. */
const STORED_MODEL = projectionModel({
  generation: "legislation_v4",
  loopTurnMs: 24 * 60 * 60_000,
});

const { target: TARGET, publishDelayMs: PUBLISH_DELAY_MS } = QUERY_ONLY_MODEL;
const SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-0000000007f1",
);
const EPOCH = 3n;
const ENTITIES_PER_RUN = 3;
const PAYLOAD = {
  text: "A published act.",
  ast: null,
  storedAst: { type: "absent" },
} as const;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let nextDocument = 1;

/** A process death at one exact point; nothing after it runs. */
class SimulatedCrash extends TaggedError("SimulatedCrash")<{
  message: string;
}> {}

type SeedOptions = {
  model: ProjectionModel;
  /** Whether each version is a Work of its own or one of a single Work's. */
  works: "separate" | "one";
};

const seedEntities = async (
  count: number,
  {
    model: { manifest, target } = QUERY_ONLY_MODEL,
    works = "separate",
  }: Partial<SeedOptions> = {},
) => {
  const work = nextDocument;
  const rows = Array.from({ length: count }, (_, position) => {
    const index = nextDocument;
    nextDocument += 1;
    const opened = works === "one" ? 2016 + position : 2016;
    const isLast = works === "separate" || position === count - 1;
    return {
      id: toSafeId<"legislationDocument">(
        `0198e331-e578-7000-8000-${String(index).padStart(12, "0")}`,
      ),
      sourceId: SOURCE_ID,
      eli: `eli/cz/sb/2016/${works === "one" ? work : index}`,
      title: `Act ${index}`,
      country: "CZE",
      language: "cs",
      documentType: "act",
      status: "current",
      effectiveDate: `${opened}-01-01`,
      versionValidFrom: `${opened}-01-01`,
      versionValidTo: isLast ? null : `${opened + 1}-01-01`,
      contentHash: "b".repeat(64),
      textS3Key: `test-corpus/${index}`,
      projectionEpoch: EPOCH,
    };
  });
  await db.insert(legislationDocuments).values(rows);
  await db.insert(corpusIndexProjectionStates).values(
    rows.map((row) => {
      const descriptor = deriveCorpusIndexProjectionDescriptor(
        manifest,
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
        ...target,
        entityId: String(row.id),
        desiredAction: "upsert" as const,
        desiredEpoch: EPOCH,
        desiredFingerprint: descriptor.fingerprint,
        desiredIndexId: descriptor.indexId,
      };
    }),
  );
  return rows.map(({ id }) => String(id));
};

/**
 * The ingest shard an engine writes to: how many records it wrote and how
 * many of them it published, in log order. `id` changes when the shard is
 * lost with its write-ahead log, so the old one is no longer listed.
 */
type FakeShard = { id: number; written: number; published: number };

/**
 * The engine as the projection sees it: documents an ingest accepted but no
 * commit published yet, the documents a census can count, and the shard
 * positions that say which acceptances are final. Every unpublished document
 * is a record of the live shard past its published position, so the
 * positions and the counts never disagree.
 */
type FakeEngine = {
  /** How old a split must be for a delete to apply to it. */
  maturationMs: number;
  unpublished: Map<string, number>;
  published: Map<string, number>;
  shard: FakeShard;
  /** Indexes whose census answers with an outage, and how many more times. */
  censusOutages: Map<string, number>;
  /** Exact counts each census returned, per revision, since the last reset. */
  censused: Map<string, number>;
  /** When each revision was first published, on the model's virtual clock. */
  publishedAt: Map<string, number>;
  /** Every delete task the engine accepted. */
  deletes: FakeDeleteTask[];
  /** The model's virtual clock, as the engine reads it. */
  nowMs: number;
};

/**
 * One accepted delete task. The engine applies it to a revision's published
 * documents only once their split matures, as Quickwit does; documents of the
 * revision still in an indexing run when the task arrives are dropped with
 * it, as the task reaches the split that run publishes.
 */
type FakeDeleteTask = { opstamp: number; revisions: readonly string[] };

const createEngine = ({ maturationMs }: ProjectionModel): FakeEngine => ({
  maturationMs,
  censusOutages: new Map(),
  unpublished: new Map(),
  published: new Map(),
  shard: { id: 0, written: 0, published: 0 },
  censused: new Map(),
  publishedAt: new Map(),
  deletes: [],
  nowMs: 0,
});

/** Apply every accepted delete to the revisions whose split has matured. */
const applyMatureDeletes = (engine: FakeEngine) => {
  for (const { revisions } of engine.deletes) {
    for (const revision of revisions) {
      const publishedAt = engine.publishedAt.get(revision);
      if (
        publishedAt !== undefined &&
        publishedAt + engine.maturationMs <= engine.nowMs
      ) {
        engine.published.delete(revision);
      }
    }
  }
};

const addCount = (counts: Map<string, number>, key: string, by: number) => {
  const next = (counts.get(key) ?? 0) + by;
  if (next === 0) {
    counts.delete(key);
  } else {
    counts.set(key, next);
  }
};

/** Where one command dies: a transaction (before it or rolled back) or an engine call. */
type CrashPoint =
  | { type: "none" }
  | { type: "transaction"; index: number; phase: "before" | "rollback" }
  | { type: "ingest" }
  | { type: "census" };

type Harness = {
  engine: FakeEngine;
  crash: CrashPoint;
  transactions: number;
  /** The prover's readings of the shard positions, kept across drains. */
  log: CorpusProjectionPublicationLog;
};

const crashIf = (harness: Harness, matches: boolean, at: string) => {
  if (matches) {
    harness.crash = { type: "none" };
    throw new SimulatedCrash({ message: `process died at ${at}` });
  }
};

const transactionRunner =
  (harness: Harness) =>
  async <TResult>(
    operation: (tx: Transaction) => Promise<TResult>,
  ): Promise<TResult> => {
    const index = harness.transactions;
    harness.transactions += 1;
    const { crash } = harness;
    const dies = crash.type === "transaction" && crash.index === index;
    crashIf(harness, dies && crash.phase === "before", `transaction ${index}`);
    return await db.transaction(async (tx) => {
      const value = await operation(asTestRaw<Transaction>(tx));
      crashIf(harness, dies, `commit of transaction ${index}`);
      return value;
    });
  };

/** How the engine takes one accepted request. */
type IngestBehavior = {
  /**
   * Publish at once, as an engine whose commit timer fires before any
   * census: the shard publishes everything written so far, in log order.
   */
  publishOnAccept: boolean;
  /** Write the request's first document twice, so a census counts excess. */
  duplicate: boolean;
};

const PROVER_ENGINE = {
  publishOnAccept: true,
  duplicate: false,
} as const satisfies IngestBehavior;

const engineClient = (
  harness: Harness,
  { publishOnAccept, duplicate }: IngestBehavior,
) => ({
  ingestQueuedBatch: async ({
    ndjson,
  }: {
    ndjson: string;
  }): Promise<CorpusIndexIngestOutcome> => {
    const lines = ndjson.split("\n");
    for (const line of duplicate ? [...lines, ...lines.slice(0, 1)] : lines) {
      const { projection_revision: revision } = JSON.parse(line);
      if (typeof revision !== "string") {
        return panic("Projection document has no revision");
      }
      writeUnpublished(harness.engine, revision, 1);
    }
    if (publishOnAccept) {
      publishAccepted(harness);
    }
    crashIf(harness, harness.crash.type === "ingest", "ingest receipt");
    return committedIngest();
  },
  readIngestShardPositions: shardPositionsOf(harness.engine),
  aggregate: async ({ indexId, query }: { indexId: string; query: string }) => {
    crashIf(harness, harness.crash.type === "census", "census");
    const outages = harness.engine.censusOutages.get(indexId) ?? 0;
    if (outages > 0) {
      harness.engine.censusOutages.set(indexId, outages - 1);
      return Result.err(
        new CorpusIndexError({ message: "search unavailable", status: 503 }),
      );
    }
    const buckets = Array.from(harness.engine.published, ([key, count]) => ({
      key,
      doc_count: count,
    })).filter(({ key }) => query.includes(`"${key}"`));
    for (const { key, doc_count } of buckets) {
      harness.engine.censused.set(key, doc_count);
    }
    return Result.ok({
      projection_revisions: {
        buckets,
        doc_count_error_upper_bound: 0,
        sum_other_doc_count: 0,
      },
    });
  },
  deleteByQuery: async ({ query }: { query: string }) => {
    const { engine } = harness;
    const revisions = revisionsNamedIn(query);
    for (const revision of revisions) {
      engine.unpublished.delete(revision);
    }
    const opstamp = engine.deletes.length + 1;
    engine.deletes.push({ opstamp, revisions });
    return Result.ok({
      opstamp,
      createdAt: Temporal.Instant.fromEpochMilliseconds(engine.nowMs),
    });
  },
  readDeleteSettlements: async ({
    tasks,
  }: {
    tasks: readonly { requiredOpstamp: number }[];
  }) => {
    const { engine } = harness;
    applyMatureDeletes(engine);
    return Result.ok(
      tasks.map(({ requiredOpstamp }) => {
        const task =
          engine.deletes.find(({ opstamp }) => opstamp === requiredOpstamp) ??
          panic(`The engine holds no delete task ${requiredOpstamp}`);
        const lagging = task.revisions.flatMap((revision) => {
          const publishedAt = engine.publishedAt.get(revision);
          return engine.published.has(revision) && publishedAt !== undefined
            ? [
                {
                  splitId: `split-${revision}`,
                  state: "Published" as const,
                  appliedOpstamp: requiredOpstamp - 1,
                  publishedAt:
                    Temporal.Instant.fromEpochMilliseconds(publishedAt),
                  maturity: {
                    type: "immature" as const,
                    maturesAt: Temporal.Instant.fromEpochMilliseconds(
                      publishedAt + engine.maturationMs,
                    ),
                  },
                },
              ]
            : [];
        });
        return Result.ok({
          requiredOpstamp,
          provingSplits: Math.max(1, lagging.length),
          excludedSplits: 0,
          laggingSplits: lagging.length,
          minAppliedOpstamp:
            lagging.length === 0 ? requiredOpstamp : requiredOpstamp - 1,
          settled: lagging.length === 0,
          laggingProvingSplits: lagging,
          laggingExcludedSplits: [],
        } satisfies CorpusIndexDeleteSettlement);
      }),
    );
  },
  search: async ({ query }: { query: string }) =>
    Result.ok({
      numHits: revisionsNamedIn(query).reduce(
        (total, revision) =>
          total + (harness.engine.published.get(revision) ?? 0),
        0,
      ),
      hits: [],
      snippets: [],
    }),
});

const PROJECTION_REVISION_TERM = /projection_revision:"(?<revision>[^"]+)"/gu;

/** The revisions an exact revision query names. */
const revisionsNamedIn = (query: string): string[] =>
  [...query.matchAll(PROJECTION_REVISION_TERM)].flatMap(({ groups }) => {
    const named = groups?.["revision"];
    return named === undefined ? [] : [named];
  });

/** The engine's own commit timer: everything accepted becomes searchable. */
const publishAccepted = (harness: Harness) => {
  for (const [revision, count] of harness.engine.unpublished) {
    addCount(harness.engine.published, revision, count);
    if (!harness.engine.publishedAt.has(revision)) {
      harness.engine.publishedAt.set(revision, harness.engine.nowMs);
    }
  }
  harness.engine.unpublished.clear();
  harness.engine.shard.published = harness.engine.shard.written;
};

/** The engine writes `count` records of `revision` to its shard, unpublished. */
const writeUnpublished = (
  engine: FakeEngine,
  revision: string,
  count: number,
) => {
  addCount(engine.unpublished, revision, count);
  engine.shard.written += count;
};

/**
 * The write-ahead log is lost before publication: its records never appear,
 * and the shard that held them is gone; the engine writes to a new one.
 */
const loseUnpublished = (engine: FakeEngine) => {
  engine.unpublished.clear();
  engine.shard = { id: engine.shard.id + 1, written: 0, published: 0 };
};

/** The live shard's positions, as the engine reports them now. */
const shardPositionsOf =
  (engine: FakeEngine): CorpusIndexClient["readIngestShardPositions"] =>
  async () => {
    const shardId = `shard-${engine.shard.id}`;
    return {
      type: "known",
      positions: {
        published: new Map([[shardId, engine.shard.published]]),
        written: new Map([[shardId, engine.shard.written]]),
      },
    };
  };

const survive = async (run: () => Promise<unknown>) => {
  const outcome = await Result.tryPromise({
    try: run,
    catch: (cause) => cause,
  });
  if (outcome.isErr() && !SimulatedCrash.is(outcome.error)) {
    throw outcome.error;
  }
};

const readIntents = async (
  entityIds: readonly string[],
  { target }: ProjectionModel = QUERY_ONLY_MODEL,
) =>
  await db
    .select({
      id: corpusIndexProjectionIntents.id,
      entityId: corpusIndexProjectionIntents.entityId,
      status: corpusIndexProjectionIntents.status,
      leaseToken: corpusIndexProjectionIntents.leaseToken,
      expectedDocumentCount: corpusIndexProjectionIntents.expectedDocumentCount,
      epoch: corpusIndexProjectionIntents.epoch,
      fingerprint: corpusIndexProjectionIntents.fingerprint,
      indexId: corpusIndexProjectionIntents.indexId,
      appendPublishBarrierAt:
        corpusIndexProjectionIntents.appendPublishBarrierAt,
    })
    .from(corpusIndexProjectionIntents)
    .where(
      and(
        eq(corpusIndexProjectionIntents.generation, target.generation),
        inArray(corpusIndexProjectionIntents.entityId, [...entityIds]),
      ),
    );

/**
 * A write reaches every active generation, so an entity can hold a state of
 * another model's generation too.
 */
const readStates = async (
  entityIds: readonly string[],
  { target }: ProjectionModel = QUERY_ONLY_MODEL,
) =>
  await db
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      desiredAction: corpusIndexProjectionStates.desiredAction,
      desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
      desiredFingerprint: corpusIndexProjectionStates.desiredFingerprint,
      desiredIndexId: corpusIndexProjectionStates.desiredIndexId,
      appliedAction: corpusIndexProjectionStates.appliedAction,
      appliedEpoch: corpusIndexProjectionStates.appliedEpoch,
      appliedFingerprint: corpusIndexProjectionStates.appliedFingerprint,
      appliedIndexId: corpusIndexProjectionStates.appliedIndexId,
      appliedRevision: corpusIndexProjectionStates.appliedRevision,
      workStatus: corpusIndexProjectionStates.workStatus,
    })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.generation, target.generation),
        inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
      ),
    );

type Command =
  | ({ type: "append"; crash: CrashPoint } & IngestBehavior)
  | { type: "publish" }
  | { type: "read" }
  | { type: "lose_unpublished" }
  | { type: "miscount"; entity: number; by: -1 | 1 }
  | { type: "advance"; ms: number }
  | { type: "prove"; crash: CrashPoint }
  | { type: "double_prove" }
  | { type: "change_desired"; entity: number }
  | { type: "erase"; entity: number }
  | { type: "sweep" }
  | { type: "turn" };

const crashPoint: fc.Arbitrary<CrashPoint> = fc.oneof(
  fc.constant({ type: "none" } as const),
  fc.record({
    type: fc.constant("transaction" as const),
    index: fc.integer({ min: 0, max: 5 }),
    phase: fc.constantFrom("before" as const, "rollback" as const),
  }),
  fc.constant({ type: "ingest" } as const),
  fc.constant({ type: "census" } as const),
);

const entity = fc.integer({ min: 0, max: ENTITIES_PER_RUN - 1 });

const commandsOf = ({
  publishDelayMs,
}: ProjectionModel): fc.Arbitrary<Command> =>
  fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        type: fc.constant("append" as const),
        publishOnAccept: fc.boolean(),
        duplicate: fc.boolean(),
        crash: crashPoint,
      }),
    },
    { weight: 2, arbitrary: fc.constant({ type: "publish" } as const) },
    { weight: 1, arbitrary: fc.constant({ type: "read" } as const) },
    {
      weight: 1,
      arbitrary: fc.constant({ type: "lose_unpublished" } as const),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        type: fc.constant("miscount" as const),
        entity,
        by: fc.constantFrom(-1 as const, 1 as const),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        type: fc.constant("advance" as const),
        // Past one barrier, or a day: no clock retires a revision.
        ms: fc.constantFrom(publishDelayMs + 1000, 24 * 60 * 60_000),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        type: fc.constant("prove" as const),
        crash: crashPoint,
      }),
    },
    { weight: 1, arbitrary: fc.constant({ type: "double_prove" } as const) },
    {
      weight: 1,
      arbitrary: fc.record({
        type: fc.constant("change_desired" as const),
        entity,
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ type: fc.constant("erase" as const), entity }),
    },
    { weight: 1, arbitrary: fc.constant({ type: "sweep" } as const) },
    { weight: 2, arbitrary: fc.constant({ type: "turn" } as const) },
  );

/** What a second prover holding the same census finds after the first. */
const REPEATED_PROOF = {
  applied: "already_applied",
  already_applied: "already_applied",
  stale_cleanup_pending: "not_accepted",
  unproven_cleanup_pending: "not_accepted",
  withdrawn: "not_accepted",
  blocked: "not_accepted",
  awaiting_publication: "awaiting_publication",
  not_accepted: "not_accepted",
} as const satisfies Record<
  AcceptedCorpusProjectionAppendProof["status"],
  AcceptedCorpusProjectionAppendProof["status"]
>;

type ModelRun = {
  model: ProjectionModel;
  harness: Harness;
  entityIds: string[];
  /** Every seeded entity projects into this one index. */
  indexId: string;
  /** Virtual time the prover and the sweep run at, ahead of the wall clock. */
  offsetMs: number;
  /** Virtual time spent in loop turns, the only time a gap is held to. */
  loopMs: number;
  /** Entities a reader has found at some step. */
  everReadable: Set<string>;
  /** Per entity a reader found before and finds no longer: since when, in loop time. */
  unreadableSince: Map<string, number>;
  /** Per entity a reader finds: the epoch of the copy it was last shown. */
  shownEpochs: Map<string, bigint>;
  /**
   * Per scheduled wait (a cleanup fence or a retry, keyed by row and the
   * transition that set it): the virtual offset it was scheduled at.
   */
  scheduledAt: Map<string, number>;
};

/** The database clock moved ahead by the run's virtual offset. */
const now = async (run: ModelRun) => {
  const row = (
    await db.execute<{ ms: number }>(
      sql`SELECT (extract(epoch FROM ${dbClock.fromNow(run.offsetMs)}) * 1000)::float8 AS ms`,
    )
  ).rows.at(0);
  return new Date(row?.ms ?? panic("The database returned no clock"));
};

const acceptedIntentOf = async (run: ModelRun, index: number) =>
  (await readIntents(run.entityIds, run.model)).find(
    (intent) =>
      intent.entityId === run.entityIds.at(index) &&
      intent.status === "append_committed",
  );

/**
 * The model's provers run on a virtual clock ahead of the database clock the
 * append cycle records acceptances on, and date their readings by it. A
 * reading kept from an earlier proof would then date an acceptance recorded
 * after it, but before its virtual instant, as covered, so each proof starts
 * a log of its own: its one reading covers every acceptance recorded so far.
 */
const proveDrain = async (run: ModelRun) =>
  await drainCorpusProjectionProofs({
    runInTransaction: transactionRunner(run.harness),
    client: engineClient(run.harness, PROVER_ENGINE),
    log: createCorpusProjectionPublicationLog(),
    ...run.model.target,
    scope: { type: "subjects", entityIds: run.entityIds.map(toLegislationId) },
    testNow: await now(run),
  });

/**
 * What a reader is served: per entity, the revision its state names and how
 * many of that revision's documents the engine holds. Readers address only
 * the named revision, so this is the whole of what a search can return.
 */
const readerView = async (run: ModelRun) =>
  (await readStates(run.entityIds, run.model)).flatMap(
    ({ entityId, appliedRevision }) =>
      appliedRevision === null
        ? []
        : [
            {
              entityId,
              revision: appliedRevision,
              served: run.harness.engine.published.get(appliedRevision) ?? 0,
            },
          ],
  );

/** The index a seeded entity desires, read once before any command moves it. */
const desiredIndexOf = async (
  entityId: string,
  { target }: ProjectionModel = QUERY_ONLY_MODEL,
) =>
  (
    await db
      .select({ indexId: corpusIndexProjectionStates.desiredIndexId })
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.generation, target.generation),
          eq(corpusIndexProjectionStates.entityId, entityId),
        ),
      )
  ).at(0)?.indexId ?? panic("Seeded entity has no index");

/**
 * A changed desired state restarts its work, as the desired writer does and
 * the database guard requires.
 */
const FRESH_WORK = {
  workStatus: "eligible",
  retryNotBefore: null,
  failureAttempts: 0,
  noProgressAttempts: 0,
  lastFailureKind: null,
  lastFailureMessage: null,
} as const;

const subjectsOf = (run: ModelRun) => ({
  type: "subjects" as const,
  entityIds: run.entityIds.map(toLegislationId),
});

/** One erasure turn, which also retires the copies replacements wait behind. */
const erasureTurn = async (run: ModelRun) => {
  // Read before the transaction: the clock is read on another connection.
  const testNow = await now(run);
  return await transactionRunner(run.harness)(
    async (tx) =>
      await advanceCorpusProjectionErasuresTx(tx, {
        ...run.model.target,
        scope: subjectsOf(run),
        limit: ENTITIES_PER_RUN,
        testNow,
      }),
  );
};

/**
 * The model's virtual clock reaching what waits on the database clock. The
 * append cycle, the cleanup claim and the settlement read the database clock,
 * which the model's turns and advances do not move, while the provers write
 * instants on the virtual one. So a wait is measured on the clock that set
 * it: a cleanup fence or a retry waits for its own length past the
 * transition that scheduled it (its row's `updated_at`, written by the same
 * statement on the same clock), and it falls due once that much virtual time
 * has passed since the model first saw it, which is the turn that scheduled
 * it. Then a cleanup's whole timeline moves back until its fence is now,
 * every instant by the same amount so their order holds, and a retry falls
 * due now. What is not yet due stays as it is: the state a retirement
 * deferred waits for its settlement's wake.
 */
const elapseDatabaseClock = async (run: ModelRun, elapsedMs: number) => {
  const firstSeenAt = run.offsetMs - elapsedMs;
  const isDue = (key: string, waitMs: number) => {
    const scheduledAt = run.scheduledAt.get(key) ?? firstSeenAt;
    run.scheduledAt.set(key, scheduledAt);
    return run.offsetMs - scheduledAt >= waitMs;
  };
  const waitMs = (until: AnyPgColumn, from: AnyPgColumn) =>
    sql<number>`(extract(epoch FROM (${until} - ${from})) * 1000)::float8`;
  const intents = corpusIndexProjectionIntents;
  const fences = await db
    .select({
      id: intents.id,
      scheduledBy: sql<string>`${intents.updatedAt}::text`,
      waitMs: waitMs(intents.cleanupNotBefore, intents.updatedAt),
    })
    .from(intents)
    .where(
      and(
        eq(intents.generation, run.model.target.generation),
        inArray(intents.entityId, run.entityIds),
        eq(intents.status, "cleanup_pending"),
        sql`${intents.cleanupNotBefore} > now()`,
      ),
    );
  const dueFences = fences
    .filter(({ id, scheduledBy, waitMs: wait }) =>
      isDue(`fence:${id}:${scheduledBy}`, wait),
    )
    .map(({ id }) => id);
  if (dueFences.length > 0) {
    const lead = sql`(${intents.cleanupNotBefore} - now())`;
    const back = (column: AnyPgColumn) => sql`${column} - ${lead}`;
    await travelCorpusProjectionClock(
      client,
      async () =>
        await db
          .update(intents)
          .set({
            appendStartedAt: back(intents.appendStartedAt),
            appendCommittedAt: back(intents.appendCommittedAt),
            appliedAt: back(intents.appliedAt),
            appendPublishBarrierAt: back(intents.appendPublishBarrierAt),
            cleanupNotBefore: back(intents.cleanupNotBefore),
          })
          .where(inArray(intents.id, dueFences)),
    );
  }
  const states = corpusIndexProjectionStates;
  const retries = await db
    .select({
      entityId: states.entityId,
      scheduledBy: sql<string>`${states.updatedAt}::text`,
      waitMs: waitMs(states.retryNotBefore, states.updatedAt),
    })
    .from(states)
    .where(
      and(
        eq(states.generation, run.model.target.generation),
        inArray(states.entityId, run.entityIds),
        sql`${states.retryNotBefore} > now()`,
      ),
    );
  const dueRetries = retries
    .filter(({ entityId, scheduledBy, waitMs: wait }) =>
      isDue(`retry:${entityId}:${scheduledBy}`, wait),
    )
    .map(({ entityId }) => entityId);
  if (dueRetries.length > 0) {
    await db
      .update(states)
      .set({ retryNotBefore: sql`now()` })
      .where(
        and(
          eq(states.generation, run.model.target.generation),
          inArray(states.entityId, dueRetries),
        ),
      );
  }
};

/** Claim the cleanup that is due, send its exact delete, and record it. */
const cleanupTurn = async (run: ModelRun) => {
  const runTx = transactionRunner(run.harness);
  // On the database clock, as its due check and the settlement that follows
  // are: `elapseDatabaseClock` brings the turns' time to it.
  const claim = await runTx(
    async (tx) =>
      await claimCorpusProjectionCleanupTx(tx, {
        ...run.model.target,
        scope: subjectsOf(run),
        indexId: run.indexId,
        limit: 16,
        leaseMs: 60_000,
      }),
  );
  const leaseToken = claim.leases.at(0)?.leaseToken;
  if (leaseToken === undefined) {
    return;
  }
  const intentIds = claim.leases.map(({ intentId }) => intentId);
  const receipt = await engineClient(run.harness, PROVER_ENGINE).deleteByQuery(
    coalescedCorpusProjectionDeleteBatch(run.indexId, intentIds),
  );
  const task = receipt.isOk() ? receipt.value : panic("Fake delete failed");
  await runTx(
    async (tx) =>
      await recordCorpusProjectionDeleteTx(tx, {
        intentIds,
        indexId: run.indexId,
        leaseToken,
        deleteOpstamp: task.opstamp,
        deleteTaskCreatedAt: task.createdAt,
      }),
  );
};

/** Settle what the engine proves deleted, reissue survivors, release the rest. */
const settlementTurn = async (run: ModelRun) => {
  const runTx = transactionRunner(run.harness);
  const leases = await runTx(
    async (tx) =>
      await claimCorpusProjectionCleanupSettlementTx(tx, {
        ...run.model.target,
        scope: subjectsOf(run),
        indexId: run.indexId,
        limit: 16,
        taskLimit: 4,
        leaseMs: 60_000,
      }),
  );
  if (leases.length === 0) {
    return;
  }
  const verdicts = await CorpusProjectionCleanupSettlementProof.verifyAll({
    client: engineClient(run.harness, PROVER_ENGINE),
    indexId: run.indexId,
    leases,
    testNow: Temporal.Instant.fromEpochMilliseconds(run.harness.engine.nowMs),
  });
  for (const { lease, result } of verdicts) {
    const verdict = result.isOk() ? result.value : panic("Settlement failed");
    if (verdict.status === "verified") {
      // db-await-in-loop: each verdict is its own transition
      await runTx(
        async (tx) =>
          await settleCorpusProjectionCleanupTx(tx, { proof: verdict.proof }),
      );
    } else if (verdict.reason === "survivor") {
      // db-await-in-loop: each verdict is its own transition
      await runTx(
        async (tx) =>
          await reissueCorpusProjectionCleanupTx(tx, {
            reissue: verdict.reissue,
          }),
      );
    } else {
      // db-await-in-loop: each verdict is its own transition
      await runTx(
        async (tx) =>
          await releaseCorpusProjectionCleanupSettlementTx(tx, { lease }),
      );
    }
  }
};

const applyCommand = async (run: ModelRun, next: Command) => {
  const { harness } = run;
  const { generation } = run.model.target;
  harness.engine.nowMs = (await now(run)).getTime();
  switch (next.type) {
    case "append":
      harness.crash = next.crash;
      harness.transactions = 0;
      await survive(
        async () =>
          await executeCorpusProjectionAppendCycle({
            runInTransaction: transactionRunner(harness),
            client: engineClient(harness, next),
            pacer: unpacedCorpusProjectionAppendPacer(),
            ...run.model.target,
            scope: {
              type: "subjects",
              entityIds: run.entityIds.map(toLegislationId),
            },
            limit: ENTITIES_PER_RUN,
            fillWindowMs: 600_000,
            payloadReadConcurrency: 2,
            retryDelayMs: 5000,
            payloadRetryLimit: 3,
            payloadReader: async () => Result.ok(PAYLOAD),
          }),
      );
      harness.crash = { type: "none" };
      return;
    case "publish":
      publishAccepted(harness);
      return;
    case "read": {
      const intents = await readIntents(run.entityIds, run.model);
      for (const { revision, served } of await readerView(run)) {
        const named = intents.find(({ id }) => id === revision);
        // Every document of the named revision, each once: never a partial
        // copy, never an accepted one still awaiting proof, never twice.
        expect(named?.status).toBe("applied");
        expect(served).toBe(
          named?.expectedDocumentCount ?? panic("Named revision has no count"),
        );
      }
      return;
    }
    case "lose_unpublished":
      loseUnpublished(harness.engine);
      return;
    case "miscount": {
      const accepted = await acceptedIntentOf(run, next.entity);
      if (
        accepted !== undefined &&
        // Records publish in log order, so a revision none of whose documents
        // are published cannot show an extra copy of one.
        harness.engine.published.has(accepted.id)
      ) {
        addCount(harness.engine.published, accepted.id, next.by);
      }
      return;
    }
    case "advance":
      run.offsetMs += next.ms;
      return;
    case "prove":
      harness.crash = next.crash;
      harness.transactions = 0;
      await survive(async () => await proveDrain(run));
      harness.crash = { type: "none" };
      return;
    case "double_prove": {
      const accepted = (await readIntents(run.entityIds, run.model)).filter(
        ({ status }) => status === "append_committed",
      );
      if (accepted.length === 0) {
        return;
      }
      const at = await now(run);
      // Read before the census, as the drain does; see `proveDrain`.
      const publication = await observeCorpusProjectionPublication({
        runInTransaction: transactionRunner(harness),
        client: engineClient(harness, PROVER_ENGINE),
        log: createCorpusProjectionPublicationLog(),
        indexId: run.indexId,
        publishDelayMs: run.model.publishDelayMs,
        testNow: at,
      });
      const census = await proveCorpusProjectionRevisionsPresent({
        client: engineClient(harness, PROVER_ENGINE),
        indexId: run.indexId,
        expected: accepted.map(({ id, expectedDocumentCount }) => ({
          revision: id,
          documentCount:
            expectedDocumentCount ?? panic("Accepted revision has no count"),
        })),
      });
      const value = census.isOk() ? census.value : panic("Census failed");
      const prove = async () =>
        await db.transaction(async (raw) => {
          const tx = asTestRaw<Transaction>(raw);
          return await proveAcceptedCorpusProjectionAppendsTx(tx, {
            indexId: run.indexId,
            census: value,
            timing: await proofTimingAt(tx, { testNow: at, publication }),
            testNow: at,
          });
        });
      const first = await prove();
      const second = await prove();
      // The second prover acts on nothing the first one already decided.
      expect(second.map(({ status }) => status)).toEqual(
        first.map(({ status }) => REPEATED_PROOF[status]),
      );
      return;
    }
    case "change_desired":
      await db
        .update(corpusIndexProjectionStates)
        .set({
          desiredAction: "upsert",
          desiredEpoch: sql`${corpusIndexProjectionStates.desiredEpoch} + 1`,
          desiredFingerprint: "c".repeat(64),
          desiredIndexId: run.indexId,
          ...FRESH_WORK,
        })
        .where(
          and(
            eq(corpusIndexProjectionStates.generation, generation),
            eq(
              corpusIndexProjectionStates.entityId,
              run.entityIds.at(next.entity) ?? panic("No such entity"),
            ),
          ),
        );
      return;
    case "erase": {
      const entityId = run.entityIds.at(next.entity) ?? panic("No such entity");
      await db
        .update(corpusIndexProjectionStates)
        .set({
          desiredAction: "erase",
          desiredEpoch: sql`${corpusIndexProjectionStates.desiredEpoch} + 1`,
          desiredFingerprint: null,
          desiredIndexId: null,
          ...FRESH_WORK,
        })
        .where(
          and(
            eq(corpusIndexProjectionStates.generation, generation),
            eq(corpusIndexProjectionStates.entityId, entityId),
          ),
        );
      const erasedAt = await now(run);
      await db.transaction(
        async (tx) =>
          await advanceCorpusProjectionErasuresTx(asTestRaw<Transaction>(tx), {
            ...run.model.target,
            scope: { type: "subjects", entityIds: [toLegislationId(entityId)] },
            limit: 1,
            testNow: erasedAt,
          }),
      );
      return;
    }
    case "sweep": {
      // The sweep compares leases with the database clock; a lease the
      // virtual clock has passed expires now.
      await db
        .update(corpusIndexProjectionIntents)
        .set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            inArray(corpusIndexProjectionIntents.entityId, run.entityIds),
            inArray(corpusIndexProjectionIntents.status, [
              "reserved",
              "append_started",
            ]),
            // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- both sides are database instants, never a round-tripped Date
            sql`${corpusIndexProjectionIntents.leaseExpiresAt} <= ${dbClock.fromNow(run.offsetMs)}`,
          ),
        );
      const sweptAt = await now(run);
      await db.transaction(
        async (tx) =>
          await recoverExpiredCorpusProjectionIntentsTx(
            asTestRaw<Transaction>(tx),
            {
              ...run.model.target,
              scope: {
                type: "subjects",
                entityIds: run.entityIds.map(toLegislationId),
              },
              limit: 16,
              testNow: sweptAt,
            },
          ),
      );
      return;
    }
    case "turn":
      // One turn of the projection loop, in its order and without a fault:
      // expired leases, erasures and retirements, cleanup and its
      // settlement, erasures again, appends; the engine's commit timer, then
      // the turn's time passes and the proof runs past it.
      harness.crash = { type: "none" };
      harness.transactions = 0;
      await applyCommand(run, { type: "sweep" });
      await erasureTurn(run);
      await cleanupTurn(run);
      await settlementTurn(run);
      await erasureTurn(run);
      await applyCommand(run, {
        type: "append",
        crash: { type: "none" },
        publishOnAccept: false,
        duplicate: false,
      });
      await applyCommand(run, { type: "publish" });
      run.offsetMs += run.model.loopTurnMs;
      run.loopMs += run.model.loopTurnMs;
      await elapseDatabaseClock(run, run.model.loopTurnMs);
      await applyCommand(run, { type: "prove", crash: { type: "none" } });
      return;
    default:
      next satisfies never;
      panic(`Unhandled model command: ${String(next)}`);
  }
};

const toLegislationId = (entityId: string) =>
  toSafeId<"legislationDocument">(entityId);

type ObservedIntent = Awaited<ReturnType<typeof readIntents>>[number];

/**
 * What must hold after every step, crash or not: an accepted revision holds
 * no lease, a revision became applied only in a step whose census counted it
 * exactly, every applied revision still has exactly its documents, a revision
 * its state still wants left acceptance for cleanup only when a census
 * counted it in excess or none of its documents could still publish, and no
 * entity has more than one revision in flight beside the one it serves.
 */
const assertStepInvariants = async (
  run: ModelRun,
  before: readonly ObservedIntent[],
  step: Command,
) => {
  const intents = await readIntents(run.entityIds, run.model);
  const states = await readStates(run.entityIds, run.model);
  const statusBefore = new Map(before.map(({ id, status }) => [id, status]));
  for (const intent of intents) {
    if (intent.status === "append_committed") {
      expect(intent.leaseToken).toBeNull();
      expect(intent.appendPublishBarrierAt).not.toBeNull();
    }
    const state = states.find(({ entityId }) => entityId === intent.entityId);
    const stillWanted =
      state?.desiredAction === "upsert" &&
      state.desiredEpoch === intent.epoch &&
      state.desiredFingerprint === intent.fingerprint &&
      state.desiredIndexId === intent.indexId;
    if (
      statusBefore.get(intent.id) === "append_committed" &&
      intent.status === "cleanup_pending" &&
      stillWanted
    ) {
      const expected =
        intent.expectedDocumentCount ?? panic("Retired revision has no count");
      const counted = run.harness.engine.censused.get(intent.id) ?? 0;
      // No document of it is left to publish: its publication is final.
      const final = !run.harness.engine.unpublished.has(intent.id);
      expect({ step: step.type, excess: counted > expected, final }).toEqual(
        expect.objectContaining(
          counted > expected ? { excess: true } : { final: true },
        ),
      );
    }
    if (intent.status !== "applied") {
      continue;
    }
    if (statusBefore.get(intent.id) !== "applied") {
      expect({
        step: step.type,
        proven: run.harness.engine.censused.get(intent.id),
      }).toEqual({
        step: step.type,
        proven:
          intent.expectedDocumentCount ??
          panic("Applied revision has no count"),
      });
      // Acceptance never applies: only a proof's exact census does, one
      // of its own or the one that ends a loop turn.
      expect(["prove", "double_prove", "turn"]).toContain(step.type);
    }
    expect(run.harness.engine.published.get(intent.id)).toBe(
      intent.expectedDocumentCount ?? panic("Applied revision has no count"),
    );
  }
  for (const state of states) {
    const served = intents.find(({ id }) => id === state.appliedRevision);
    if (state.appliedRevision !== null) {
      expect(served?.entityId).toBe(state.entityId);
    }
    const inFlight = intents.filter(
      ({ entityId, id, status }) =>
        entityId === state.entityId &&
        id !== state.appliedRevision &&
        status !== "settled" &&
        status !== "cancelled",
    );
    expect(inFlight.length).toBeLessThanOrEqual(
      run.model.retrieval.type === "stored"
        ? CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES
        : 1,
    );
  }
};

/**
 * What a legislation search may show, by the predicate and the revision it
 * reads with every candidate: the entities whose named copy the engine holds
 * whole, and the epoch of that copy.
 */
const readableCopies = async (
  run: ModelRun,
  intents: readonly ObservedIntent[],
): Promise<ReadonlyMap<string, bigint>> => {
  const { generation } = run.model.target;
  const ids = run.entityIds.map(toLegislationId);
  const rows = await db
    .select({
      id: legislationDocuments.id,
      revision: legislationCorpusAppliedRevision(generation),
    })
    .from(legislationDocuments)
    .where(
      and(
        inArray(legislationDocuments.id, ids),
        servedLegislationCorpusProjection(generation, ids),
      ),
    );
  return new Map(
    rows.flatMap(({ id, revision }) => {
      const named = intents.find((intent) => intent.id === revision);
      return named !== undefined &&
        run.harness.engine.published.get(named.id) ===
          named.expectedDocumentCount
        ? [[String(id), named.epoch] as const]
        : [];
    }),
  );
};

/**
 * What must also hold after every step, in a generation whose hits carry
 * their revision: a version a reader found before and that is still wanted is
 * found after the step as well, at no older a copy. There is no gap to bound,
 * since the replacement is appended and proven beside the copy it replaces.
 */
const assertNeverMissing = async (run: ModelRun, step: Command) => {
  const intents = await readIntents(run.entityIds, run.model);
  const readable = await readableCopies(run, intents);
  for (const state of await readStates(run.entityIds, run.model)) {
    const { entityId } = state;
    const shown = readable.get(entityId);
    if (state.desiredAction !== "upsert") {
      // An erased version answers nothing, however much of it is left.
      expect({ step: step.type, entityId, shown }).toEqual({
        step: step.type,
        entityId,
        shown: undefined,
      });
      run.shownEpochs.delete(entityId);
      continue;
    }
    const before = run.shownEpochs.get(entityId);
    if (before !== undefined) {
      // Fails with the state and its revisions, so a lost version says why.
      const kept = shown !== undefined && shown >= before;
      expect({
        step: step.type,
        entityId,
        lost: kept
          ? null
          : {
              before,
              shown,
              state,
              revisions: intents
                .filter((intent) => intent.entityId === entityId)
                .map(({ id, status, epoch }) => ({ id, status, epoch })),
            },
      }).toEqual({ step: step.type, entityId, lost: null });
    }
    if (shown !== undefined) {
      // Once the replacement is applied, only its own hits are shown.
      expect(shown).toBe(state.appliedEpoch ?? panic("Shown without a copy"));
      run.shownEpochs.set(entityId, shown);
    }
  }
};

/**
 * What must also hold after every step, in a generation whose hits do not
 * carry their revision:
 *
 * - At most one copy per entity in the index: no revision is appended while
 *   another of the entity still has documents there, the named copy
 *   included, so a reader never meets two.
 * - The gap is bounded: an entity a reader found before, and still wants,
 *   is found again within the model's gap bound of loop time. A reader finds
 *   it through the copy its state names (`readableCopies`), which answers
 *   until the erasure turn retires it.
 */
const assertOneCopyAndBoundedGap = async (
  run: ModelRun,
  loopBefore: number,
  step: Command,
) => {
  const intents = await readIntents(run.entityIds, run.model);
  const states = await readStates(run.entityIds, run.model);
  const { engine } = run.harness;
  const readable = await readableCopies(run, intents);
  for (const entityId of run.entityIds) {
    const copies = intents.filter(
      ({ id, entityId: owner }) =>
        owner === entityId &&
        ((engine.published.get(id) ?? 0) > 0 ||
          (engine.unpublished.get(id) ?? 0) > 0),
    );
    // Fails with the copies named, by status.
    expect({
      step: step.type,
      entityId,
      copies: copies.length > 1 ? copies.map(({ status }) => status) : [],
    }).toEqual({ step: step.type, entityId, copies: [] });
  }
  for (const state of states) {
    if (readable.has(state.entityId)) {
      run.everReadable.add(state.entityId);
      run.unreadableSince.delete(state.entityId);
      continue;
    }
    if (
      !run.everReadable.has(state.entityId) ||
      state.desiredAction !== "upsert" ||
      state.workStatus === "blocked"
    ) {
      run.unreadableSince.delete(state.entityId);
      continue;
    }
    const since = run.unreadableSince.get(state.entityId) ?? loopBefore;
    run.unreadableSince.set(state.entityId, since);
    const withinBound = run.loopMs - since <= run.model.gapBoundMs;
    // Fails with the state and its revisions, so a stuck entity says why.
    expect({
      step: step.type,
      entityId: state.entityId,
      withinBound,
      stuck: withinBound
        ? null
        : {
            state,
            revisions: intents
              .filter(({ entityId }) => entityId === state.entityId)
              .map(({ id, status, epoch }) => ({
                id,
                status,
                epoch,
                published: engine.published.get(id) ?? 0,
              })),
          },
    }).toEqual({
      step: step.type,
      entityId: state.entityId,
      withinBound: true,
      stuck: null,
    });
  }
};

/**
 * One model step: the command, then every per-step invariant over what it
 * left behind.
 */
const step = async (run: ModelRun, next: Command) => {
  const before = await readIntents(run.entityIds, run.model);
  const loopBefore = run.loopMs;
  run.harness.engine.censused.clear();
  await applyCommand(run, next);
  await assertStepInvariants(run, before, next);
  const { retrieval } = run.model;
  switch (retrieval.type) {
    case "query_only":
      await assertOneCopyAndBoundedGap(run, loopBefore, next);
      return;
    case "stored":
      await assertNeverMissing(run, next);
      return;
    default:
      retrieval satisfies never;
      panic(`Unhandled revision retrieval: ${String(retrieval)}`);
  }
};

/** Every entity that wants a copy is served what it wants, and nothing is in flight. */
const quiescent = async (run: ModelRun) => {
  const intents = await readIntents(run.entityIds, run.model);
  const states = await readStates(run.entityIds, run.model);
  return (
    intents.every(({ status }) =>
      ["applied", "settled", "cancelled", "withdrawn"].includes(status),
    ) &&
    states.every(
      (state) =>
        state.desiredAction !== "upsert" ||
        state.workStatus === "blocked" ||
        (state.appliedEpoch === state.desiredEpoch &&
          state.appliedFingerprint === state.desiredFingerprint),
    )
  );
};

/**
 * Quiescence: every revision whose append was accepted has a decided fate.
 * One still current and exactly published is applied; every other one is
 * cleanup work behind its barrier, with nothing left accepted or started.
 * Then the loop turns, each turn a step, until nothing is left to do, at
 * most as many turns as the gap bound spans: every entity that still wants a
 * copy must end with exactly one applied copy of what it wants. Where hits do
 * not carry their revision that includes an entity whose desired state moved
 * past its applied copy: the erasure turn retires the copy, and the
 * replacement is appended once the copy's delete lands.
 */
const drainAndAssertConverged = async (run: ModelRun) => {
  // Steps, so every invariant holds between them too.
  await step(run, { type: "publish" });
  await step(run, { type: "advance", ms: 30 * 60_000 });
  await step(run, { type: "sweep" });
  await step(run, { type: "prove", crash: { type: "none" } });
  const decided = await readIntents(run.entityIds, run.model);
  for (const intent of decided) {
    expect([
      "applied",
      "cleanup_pending",
      "cleanup_committed",
      "settled",
      "cancelled",
    ]).toContain(intent.status);
  }
  for (let turn = 0; turn < run.model.drainTurns; turn += 1) {
    // db-await-in-loop: each turn reads what the one before it left
    if (await quiescent(run)) {
      break;
    }
    // db-await-in-loop: the loop's turns run in order
    await step(run, { type: "turn" });
  }
  // The read is a step too: one copy and a bounded gap, asserted once more
  // over the state the drain ends in.
  await step(run, { type: "read" });
  const intents = await readIntents(run.entityIds, run.model);
  const states = await readStates(run.entityIds, run.model);
  for (const state of states) {
    const own = intents.filter(({ entityId }) => entityId === state.entityId);
    const applied = own.filter(({ status }) => status === "applied");
    expect(applied.length).toBeLessThanOrEqual(1);
    const served = applied.at(0);
    if (served !== undefined) {
      expect(state.appliedRevision).toBe(served.id);
    }
    expect(own.some(({ status }) => status === "append_committed")).toBe(false);
    if (state.desiredAction === "upsert" && state.workStatus !== "blocked") {
      // Fails with the state and its revisions, so a stuck entity says why.
      const converged =
        served?.fingerprint ===
        (state.desiredFingerprint ?? panic("Upsert state has no fingerprint"));
      expect({
        converged,
        stuck: converged
          ? null
          : {
              state,
              revisions: own.map(({ id, status, epoch, fingerprint }) => ({
                id,
                status,
                epoch,
                fingerprint,
              })),
            },
      }).toEqual({ converged: true, stuck: null });
    }
  }
};

beforeAll(async () => {
  client = await createTestPglite();
  await optOutOfCorpusProjectionSeedingGuard(client, {
    reason:
      "Exercises the projection store, executor and serving pipeline on canonical rows and desired states this suite stands up as fixtures; no desired writer runs here, and the writer suites keep the guard.",
  });
  db = drizzle({ client });
  await db.insert(corpusIndexGenerations).values(
    [QUERY_ONLY_MODEL, STORED_MODEL].map(({ target, manifest }) => ({
      ...target,
      cluster: manifest.cluster,
      manifestDigest: corpusIndexManifestDigest(manifest),
      status: "building" as const,
    })),
  );
  await db.insert(legislationSources).values({
    id: SOURCE_ID,
    adapterKey: "projection-accept-prove-test",
    name: "Projection accept and prove test",
    descriptor: null,
  });
});

afterAll(async () => {
  await client.close();
});

/** Fresh versions of one Work, wanted by the model's generation, none appended. */
const startModelRun = async (model: ProjectionModel): Promise<ModelRun> => {
  const entityIds = await seedEntities(ENTITIES_PER_RUN, {
    model,
    works: "one",
  });
  return {
    model,
    harness: freshHarness(NO_CRASH, model),
    entityIds,
    indexId: await desiredIndexOf(
      entityIds.at(0) ?? panic("Model run has no entity"),
      model,
    ),
    offsetMs: 0,
    loopMs: 0,
    everReadable: new Set(),
    unreadableSince: new Map(),
    shownEpochs: new Map(),
    scheduledAt: new Map(),
  };
};

/**
 * One model run: fresh entities, `commands` with the step invariants after
 * each, then the drain to quiescence.
 */
const runModel = async (
  commands: readonly Command[],
  model: ProjectionModel = QUERY_ONLY_MODEL,
) => {
  const run = await startModelRun(model);
  for (const next of commands) {
    // db-await-in-loop: the model's commands run in order
    await step(run, next);
  }
  await drainAndAssertConverged(run);
  return run;
};
describe("accept, then prove", () => {
  test(
    "every accepted revision converges, applied only through an exact proof, under a crash at any step",
    async () => {
      await assertProperty(
        "every accepted revision converges, applied only through an exact proof, under a crash at any step",
        fc.asyncProperty(
          fc.array(commandsOf(QUERY_ONLY_MODEL), {
            minLength: 1,
            maxLength: 10,
          }),
          async (commands) => {
            await runModel(commands);
          },
        ),
        { numRuns: 64 },
      );
    },
    propertyTestTimeout(300_000),
  );

  test(
    "a searchable version that is still wanted is never missing while its replacements are written, proven, deleted and recovered",
    async () => {
      await assertProperty(
        "a searchable version that is still wanted is never missing while its replacements are written, proven, deleted and recovered",
        fc.asyncProperty(
          fc.array(commandsOf(STORED_MODEL), { minLength: 1, maxLength: 14 }),
          async (commands) => {
            await runModel(commands, STORED_MODEL);
          },
        ),
        { numRuns: 64 },
      );
    },
    propertyTestTimeout(300_000),
  );

  test("a version written five times before a delete settles keeps answering, and its fifth copy waits", async () => {
    // Hourly turns, so every write lands days before a split matures and no
    // delete settles while the copies reach the cap.
    const model = projectionModel({
      generation: "legislation_v4",
      loopTurnMs: 60 * 60_000,
    });
    const run = await startModelRun(model);
    const { target, retrieval, maturationMs } = model;
    const entityId = run.entityIds.at(0) ?? panic("Model run has no entity");
    const write = async () => {
      await step(run, { type: "change_desired", entity: 0 });
      // Enough to find what the row now holds, issue the older copy's delete,
      // append and prove.
      for (let turn = 0; turn < 4; turn += 1) {
        // db-await-in-loop: the loop's turns run in order
        await step(run, { type: "turn" });
      }
    };
    const shown = async () =>
      (
        await readableCopies(run, await readIntents(run.entityIds, run.model))
      ).get(entityId);
    const hold = async () =>
      (
        await db
          .select({ hold: corpusProjectionAppendHold(retrieval) })
          .from(corpusIndexProjectionStates)
          .where(
            and(
              eq(corpusIndexProjectionStates.generation, target.generation),
              eq(corpusIndexProjectionStates.entityId, entityId),
            ),
          )
      ).at(0)?.hold;

    await step(run, { type: "turn" });
    expect(await shown()).toBe(EPOCH);
    for (
      let copy = 2;
      copy <= CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES;
      copy += 1
    ) {
      // db-await-in-loop: the writes land in order
      await write();
      // db-await-in-loop: read after the write before the next one
      expect(await shown()).toBe(EPOCH + BigInt(copy - 1));
    }
    const served = await shown();
    await write();
    expect(await hold()).toBe("held_by_unsettled_deletes");
    expect(await shown()).toBe(served);

    // The wait is the gate's, not a retry the append loop keeps taking.
    const reserved = await transactionScopedDb(db)(
      async (tx) =>
        await reserveCorpusProjectionIntentsTx(tx, {
          ...target,
          scope: subjectsOf(run),
          limit: ENTITIES_PER_RUN,
          leaseMs: 60_000,
        }),
    );
    expect(reserved).toEqual([]);

    // The deletes settle once their splits mature; the fifth copy is appended
    // then, and the version answered through every step in between.
    await step(run, { type: "advance", ms: maturationMs });
    await step(run, { type: "turn" });
    await step(run, { type: "turn" });
    expect(await shown()).toBe(
      EPOCH + BigInt(CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES),
    );
  });

  // Seed 20260901, path 15:2:0:2:4:5, shrunk, before the model's loop turn.
  test("a desired state moved past a proven copy converges: the copy is erased, then the replacement appended", async () => {
    const run = await runModel([
      {
        type: "append",
        publishOnAccept: true,
        duplicate: false,
        crash: { type: "census" },
      },
      { type: "double_prove" },
      { type: "change_desired", entity: 0 },
      { type: "advance", ms: PUBLISH_DELAY_MS + 1000 },
    ]);
    const entityId = run.entityIds.at(0) ?? panic("Model run has no entity");
    const [state] = await readStates([entityId]);
    const intents = await readIntents([entityId]);
    const replaced =
      intents.find(({ epoch }) => epoch === EPOCH) ??
      panic("The double proof applied no copy");
    // The copy the double proof applied was erased and is gone from the
    // engine; the replacement serves the moved desired state.
    expect(replaced.status).toBe("settled");
    expect(run.harness.engine.published.has(replaced.id)).toBe(false);
    expect(state).toMatchObject({
      desiredEpoch: EPOCH + 1n,
      appliedEpoch: EPOCH + 1n,
      appliedFingerprint: state?.desiredFingerprint,
    });
    expect(state?.appliedRevision).not.toBe(replaced.id);
    expect(
      intents.find(({ id }) => id === state?.appliedRevision)?.status,
    ).toBe("applied");
  });
});

type AcceptedFixture = {
  entityId: string;
  intentId: SafeId<"corpusIndexProjectionIntent">;
  indexId: string;
  leaseToken: string;
};

/** Reserve and start one entity's append, as the executor does before its request. */
const startAppend = async (): Promise<AcceptedFixture> => {
  const [entityId] = await seedEntities(1);
  const lease = (
    await db.transaction(
      async (tx) =>
        await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
          ...TARGET,
          scope: {
            type: "subjects",
            entityIds: [toLegislationId(entityId ?? panic("No entity"))],
          },
          limit: 1,
          leaseMs: 5 * 60_000,
        }),
    )
  ).at(0);
  if (lease === undefined || entityId === undefined) {
    return panic("Expected one projection lease");
  }
  expect(
    await db.transaction(
      async (tx) =>
        await startCorpusProjectionAppendTx(asTestRaw<Transaction>(tx), {
          intentId: lease.intentId,
          leaseToken: lease.leaseToken,
        }),
    ),
  ).toBe("started");
  return {
    entityId,
    intentId: lease.intentId,
    indexId: lease.indexId,
    leaseToken: lease.leaseToken,
  };
};

const recordAccepted = async (
  fixture: AcceptedFixture,
  overrides: { leaseToken?: string } = {},
) =>
  await db.transaction(
    async (tx) =>
      await recordAcceptedCorpusProjectionAppendsTx(
        asTestRaw<Transaction>(tx),
        {
          accepted: [
            {
              intentId: fixture.intentId,
              leaseToken: overrides.leaseToken ?? fixture.leaseToken,
              documentCount: 2,
            },
          ],
          delivery: { type: "ingest_api" },
        },
      ),
  );

const censusOf = async (fixture: AcceptedFixture, documents: number) => {
  const census = await proveCorpusProjectionRevisionsPresent({
    client: {
      aggregate: async () =>
        Result.ok({
          projection_revisions: {
            buckets:
              documents === 0
                ? []
                : [{ key: fixture.intentId, doc_count: documents }],
            doc_count_error_upper_bound: 0,
            sum_other_doc_count: 0,
          },
        }),
    },
    indexId: fixture.indexId,
    expected: [{ revision: fixture.intentId, documentCount: 2 }],
  });
  return census.isOk() ? census.value : panic("Census failed");
};

type ProveAtOptions = {
  /** What the census counts of the revision's two documents. */
  documents: number;
  testNow?: Date;
  /** The engine's evidence read before the census; none by default. */
  publication?: CorpusProjectionPublication;
};

const proveAt = async (
  fixture: AcceptedFixture,
  {
    documents,
    testNow,
    publication = CORPUS_PROJECTION_PUBLICATION_UNOBSERVED,
  }: ProveAtOptions,
) =>
  (
    await db.transaction(async (raw) => {
      const tx = asTestRaw<Transaction>(raw);
      return await proveAcceptedCorpusProjectionAppendsTx(tx, {
        indexId: fixture.indexId,
        census: await censusOf(fixture, documents),
        timing: await proofTimingAt(tx, { testNow, publication }),
        testNow,
      });
    })
  ).at(0);

/** One reading of the engine's shard positions for the fixture's index at `testNow`. */
const observedAt = async (
  fixture: AcceptedFixture,
  readIngestShardPositions: CorpusIndexClient["readIngestShardPositions"],
  testNow: Date,
) =>
  await observeCorpusProjectionPublication({
    runInTransaction: async (operation) =>
      await db.transaction(
        async (tx) => await operation(asTestRaw<Transaction>(tx)),
      ),
    client: { readIngestShardPositions },
    log: createCorpusProjectionPublicationLog(),
    indexId: fixture.indexId,
    publishDelayMs: PUBLISH_DELAY_MS,
    testNow,
  });

const intentRow = async (fixture: AcceptedFixture) =>
  (
    await db
      .select()
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.id, fixture.intentId))
  ).at(0) ?? panic("Missing intent");

const stateRow = async (fixture: AcceptedFixture) =>
  (
    await db
      .select()
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.generation, TARGET.generation),
          eq(corpusIndexProjectionStates.entityId, fixture.entityId),
        ),
      )
  ).at(0) ?? panic("Missing state");

const barrierOf = async (fixture: AcceptedFixture) =>
  (await intentRow(fixture)).appendPublishBarrierAt ??
  panic("Accepted revision has no barrier");

describe("recording an acceptance", () => {
  test("releases the lease and stores the count, the instant and the barrier counted from it", async () => {
    const fixture = await startAppend();
    expect(await recordAccepted(fixture)).toEqual([
      { status: "accepted", intentId: fixture.intentId },
    ]);
    const intent = await intentRow(fixture);
    expect(intent.status).toBe("append_committed");
    expect(intent.leaseToken).toBeNull();
    expect(intent.leaseExpiresAt).toBeNull();
    expect(intent.expectedDocumentCount).toBe(2);
    const acceptedAt = intent.appendCommittedAt ?? panic("No acceptance");
    expect(intent.appendPublishBarrierAt?.getTime()).toBe(
      acceptedAt.getTime() + PUBLISH_DELAY_MS,
    );
  });

  test("is a compare-and-set on the started lease", async () => {
    const fixture = await startAppend();
    expect(
      await recordAccepted(fixture, {
        leaseToken: "0198e331-e578-7000-8000-0000000007ff",
      }),
    ).toEqual([{ status: "lease_lost", intentId: fixture.intentId }]);
    expect((await intentRow(fixture)).status).toBe("append_started");
    await recordAccepted(fixture);
    expect(await recordAccepted(fixture)).toEqual([
      { status: "lease_lost", intentId: fixture.intentId },
    ]);
  });

  test("sends a revision whose desired state moved to cleanup behind its barrier", async () => {
    const fixture = await startAppend();
    await db
      .update(corpusIndexProjectionStates)
      .set({ desiredEpoch: EPOCH + 1n, desiredFingerprint: "d".repeat(64) })
      .where(eq(corpusIndexProjectionStates.entityId, fixture.entityId));
    expect(await recordAccepted(fixture)).toEqual([
      { status: "stale_cleanup_pending", intentId: fixture.intentId },
    ]);
    const intent = await intentRow(fixture);
    expect(intent.status).toBe("cleanup_pending");
    expect(intent.expectedDocumentCount).toBe(2);
    expect(intent.cleanupNotBefore?.getTime()).toBe(
      intent.appendPublishBarrierAt?.getTime(),
    );
  });
});

describe("proving an acceptance", () => {
  test("applies an exactly present revision and its state once its barrier passes, and a second prover finds it applied", async () => {
    const fixture = await startAppend();
    await recordAccepted(fixture);
    const barrier = await barrierOf(fixture);
    // An exact count before the barrier proves nothing yet: documents the
    // engine has not published could still raise it.
    const beforeBarrier = new Date(barrier.getTime() - 1);
    expect(
      await proveAt(fixture, { documents: 2, testNow: beforeBarrier }),
    ).toEqual({
      status: "awaiting_publication",
      intentId: fixture.intentId,
    });
    // Nor does one while the engine's positions still lag behind it.
    expect(
      await proveAt(fixture, {
        documents: 2,
        testNow: beforeBarrier,
        publication: await observedAt(
          fixture,
          laggingShardPositions(),
          beforeBarrier,
        ),
      }),
    ).toEqual({
      status: "awaiting_publication",
      intentId: fixture.intentId,
    });
    expect((await intentRow(fixture)).status).toBe("append_committed");
    expect((await stateRow(fixture)).appliedRevision).toBeNull();

    expect(await proveAt(fixture, { documents: 2, testNow: barrier })).toEqual({
      status: "applied",
      intentId: fixture.intentId,
      entityId: fixture.entityId,
    });
    expect((await stateRow(fixture)).appliedRevision).toBe(fixture.intentId);
    expect(await proveAt(fixture, { documents: 2, testNow: barrier })).toEqual({
      status: "already_applied",
      intentId: fixture.intentId,
    });
  });

  test("applies an exactly present revision before its barrier once the engine's positions prove its publication final", async () => {
    const fixture = await startAppend();
    await recordAccepted(fixture);
    const acceptedAt =
      (await intentRow(fixture)).appendCommittedAt ??
      panic("Accepted revision has no acceptance");
    const barrier = await barrierOf(fixture);
    // A reading taken at the acceptance's own millisecond may have preceded
    // it, so it proves nothing; one a millisecond later does.
    const atAcceptance = await observedAt(
      fixture,
      caughtUpShardPositions,
      acceptedAt,
    );
    expect(atAcceptance.type).toBe("published_through");
    expect(
      await proveAt(fixture, {
        documents: 2,
        testNow: acceptedAt,
        publication: atAcceptance,
      }),
    ).toEqual({ status: "awaiting_publication", intentId: fixture.intentId });

    const justAfter = new Date(acceptedAt.getTime() + 1);
    expect(justAfter.getTime()).toBeLessThan(barrier.getTime());
    expect(
      await proveAt(fixture, {
        documents: 2,
        testNow: justAfter,
        publication: await observedAt(
          fixture,
          caughtUpShardPositions,
          justAfter,
        ),
      }),
    ).toEqual({
      status: "applied",
      intentId: fixture.intentId,
      entityId: fixture.entityId,
    });
    expect((await stateRow(fixture)).appliedRevision).toBe(fixture.intentId);
  });

  /** The retired revision's cleanup and its state's uncharged retry. */
  const expectRetiredUncharged = async (
    fixture: AcceptedFixture,
    { barrier, retiredAt }: { barrier: Date; retiredAt: Date },
  ) => {
    const intent = await intentRow(fixture);
    expect(intent.status).toBe("cleanup_pending");
    expect(intent.appendPublishBarrierAt).toEqual(barrier);
    // Its delete waits for the barrier, so documents still in the commit
    // window cannot outlive it.
    expect(intent.cleanupNotBefore).toEqual(
      new Date(Math.max(retiredAt.getTime(), barrier.getTime())),
    );
    const state = await stateRow(fixture);
    expect(state.appliedRevision).toBeNull();
    expect(state.workStatus).toBe("retry_scheduled");
    expect(state.lastFailureKind).toBe("append_unknown");
    // The engine accepted every document with an exact receipt, so what it
    // then failed to publish is its fault: retried uncharged, cap kept.
    expect(state.failureAttempts).toBe(0);
    expect(state.appendRequestCap).toBe(
      CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL,
    );
  };

  test.each([
    ["absent", 0],
    ["partial", 1],
  ] as const)(
    "waits on a revision %s however late until the engine's positions prove its publication final, then retires it as unpublished",
    async (_label, documents) => {
      const fixture = await startAppend();
      await recordAccepted(fixture);
      const barrier = await barrierOf(fixture);
      // A week past the barrier: no clock retires it.
      const late = new Date(barrier.getTime() + 7 * 24 * 60 * 60_000);
      for (const publication of [
        CORPUS_PROJECTION_PUBLICATION_UNOBSERVED,
        await observedAt(fixture, laggingShardPositions(), late),
        await observedAt(fixture, unknownShardPositions, late),
      ]) {
        expect(
          await proveAt(fixture, { documents, testNow: late, publication }),
        ).toEqual({
          status: "awaiting_publication",
          intentId: fixture.intentId,
        });
      }
      expect((await intentRow(fixture)).status).toBe("append_committed");

      const published = await observedAt(fixture, caughtUpShardPositions, late);
      expect(published.type).toBe("published_through");
      expect(
        await proveAt(fixture, {
          documents,
          testNow: late,
          publication: published,
        }),
      ).toEqual({
        status: "unproven_cleanup_pending",
        intentId: fixture.intentId,
      });
      await expectRetiredUncharged(fixture, { barrier, retiredAt: late });
    },
  );

  test("retires a revision counted in excess at once, before its barrier and with no evidence of publication", async () => {
    const fixture = await startAppend();
    await recordAccepted(fixture);
    const barrier = await barrierOf(fixture);
    const beforeBarrier = new Date(barrier.getTime() - 1);
    expect(
      await proveAt(fixture, { documents: 3, testNow: beforeBarrier }),
    ).toEqual({
      status: "unproven_cleanup_pending",
      intentId: fixture.intentId,
    });
    await expectRetiredUncharged(fixture, {
      barrier,
      retiredAt: beforeBarrier,
    });
  });

  test("sends a revision whose desired state moved while it awaited proof to cleanup behind its stored barrier", async () => {
    const fixture = await startAppend();
    await recordAccepted(fixture);
    const barrier = await barrierOf(fixture);
    await db
      .update(corpusIndexProjectionStates)
      .set({ desiredEpoch: EPOCH + 1n, desiredFingerprint: "e".repeat(64) })
      .where(eq(corpusIndexProjectionStates.entityId, fixture.entityId));
    expect(await proveAt(fixture, { documents: 2 })).toEqual({
      status: "stale_cleanup_pending",
      intentId: fixture.intentId,
    });
    const intent = await intentRow(fixture);
    expect(intent.status).toBe("cleanup_pending");
    expect(intent.appendPublishBarrierAt).toEqual(barrier);
    expect(intent.cleanupNotBefore).toEqual(barrier);
    expect((await stateRow(fixture)).appliedRevision).toBeNull();
  });

  test("leaves a revision an erasure fenced to cleanup, keeping its barrier", async () => {
    const fixture = await startAppend();
    await recordAccepted(fixture);
    const barrier = await barrierOf(fixture);
    await db
      .update(corpusIndexProjectionStates)
      .set({
        desiredAction: "erase",
        desiredEpoch: EPOCH + 1n,
        desiredFingerprint: null,
        desiredIndexId: null,
      })
      .where(eq(corpusIndexProjectionStates.entityId, fixture.entityId));
    await db.transaction(
      async (tx) =>
        await advanceCorpusProjectionErasuresTx(asTestRaw<Transaction>(tx), {
          ...TARGET,
          scope: {
            type: "subjects",
            entityIds: [toLegislationId(fixture.entityId)],
          },
          limit: 1,
        }),
    );
    const fenced = await intentRow(fixture);
    expect(fenced.status).toBe("cleanup_pending");
    expect(fenced.appendPublishBarrierAt).toEqual(barrier);
    expect(await proveAt(fixture, { documents: 2 })).toEqual({
      status: "not_accepted",
      intentId: fixture.intentId,
    });
  });

  test("claims only accepted revisions whose barrier has passed", async () => {
    const fixture = await startAppend();
    await recordAccepted(fixture);
    const barrier = await barrierOf(fixture);
    const harness = freshHarness();
    harness.engine.published.set(fixture.intentId, 2);
    const cycle = async (testNow: Date) =>
      await executeCorpusProjectionProofCycle({
        runInTransaction: transactionRunner(harness),
        client: engineClient(harness, PROVER_ENGINE),
        log: harness.log,
        ...TARGET,
        scope: {
          type: "subjects",
          entityIds: [toLegislationId(fixture.entityId)],
        },
        afterIndexId: null,
        testNow,
      });
    const statusOf = async () => (await intentRow(fixture)).status;
    expect(await cycle(new Date(barrier.getTime() - 1))).toEqual({
      status: "idle",
      afterIndexId: null,
    });
    expect(await statusOf()).toBe("append_committed");
    expect(await cycle(barrier)).toMatchObject({
      status: "proved",
      claimed: 1,
      applied: 1,
    });
    expect(await statusOf()).toBe("applied");
  });
});

const appendCycle = async (
  harness: Harness,
  entityIds: readonly string[],
  behavior: IngestBehavior,
) =>
  await executeCorpusProjectionAppendCycle({
    runInTransaction: transactionRunner(harness),
    client: engineClient(harness, behavior),
    pacer: unpacedCorpusProjectionAppendPacer(),
    ...TARGET,
    scope: { type: "subjects", entityIds: entityIds.map(toLegislationId) },
    limit: Math.min(entityIds.length, ENTITIES_PER_RUN),
    fillWindowMs: 600_000,
    payloadReadConcurrency: 2,
    retryDelayMs: 5000,
    payloadRetryLimit: 3,
    payloadReader: async () => Result.ok(PAYLOAD),
  });

/**
 * One drain on the database clock, reading the engine's shard positions
 * unless `positions` stands in for them.
 */
const drain = async (
  harness: Harness,
  entityIds: readonly string[],
  positions?: CorpusIndexClient["readIngestShardPositions"],
) =>
  await drainCorpusProjectionProofs({
    runInTransaction: transactionRunner(harness),
    client: {
      ...engineClient(harness, PROVER_ENGINE),
      ...(positions === undefined
        ? {}
        : { readIngestShardPositions: positions }),
    },
    log: harness.log,
    ...TARGET,
    scope: { type: "subjects", entityIds: entityIds.map(toLegislationId) },
  });

/** Moves a committed revision's acceptance `agoMs` into the past. */
const acceptedAgo = async (entityIds: readonly string[], agoMs: number) =>
  await travelCorpusProjectionClock(
    client,
    async () =>
      await db
        .update(corpusIndexProjectionIntents)
        .set({
          appendStartedAt: sql`clock_timestamp() - ${agoMs} * interval '1 millisecond'`,
          appendCommittedAt: sql`clock_timestamp() - ${agoMs} * interval '1 millisecond'`,
          appendPublishBarrierAt: sql`clock_timestamp() - ${agoMs - PUBLISH_DELAY_MS} * interval '1 millisecond'`,
        })
        .where(
          and(
            inArray(corpusIndexProjectionIntents.entityId, [...entityIds]),
            eq(corpusIndexProjectionIntents.status, "append_committed"),
          ),
        ),
  );

const NO_CRASH = { type: "none" } as const satisfies CrashPoint;

const freshHarness = (
  crash: CrashPoint = NO_CRASH,
  model: ProjectionModel = QUERY_ONLY_MODEL,
): Harness => ({
  engine: createEngine(model),
  crash,
  transactions: 0,
  log: createCorpusProjectionPublicationLog(),
});

const statusesOf = async (entityIds: readonly string[]) =>
  (await readIntents(entityIds)).map(({ status }) => status).toSorted();

/**
 * Committed revisions past their barrier for `entityIds`, written directly,
 * with their documents published by a shard since closed; `indexId` moves
 * them and their desired state to another index.
 */
const insertProvableRevisions = async (
  harness: Harness,
  entityIds: readonly string[],
  indexId?: string,
) => {
  if (indexId !== undefined) {
    await db
      .update(corpusIndexProjectionStates)
      .set({ desiredIndexId: indexId })
      .where(inArray(corpusIndexProjectionStates.entityId, [...entityIds]));
  }
  const states = await db
    .select()
    .from(corpusIndexProjectionStates)
    .where(inArray(corpusIndexProjectionStates.entityId, [...entityIds]));
  const committedAt = sql`clock_timestamp() - ${PUBLISH_DELAY_MS + 1000} * interval '1 millisecond'`;
  await db.insert(corpusIndexProjectionIntents).values(
    states.map((state) => {
      const id = toSafeId<"corpusIndexProjectionIntent">(Bun.randomUUIDv7());
      harness.engine.published.set(id, 1);
      return {
        id,
        family: state.family,
        generation: state.generation,
        entityId: state.entityId,
        epoch: state.desiredEpoch,
        fingerprint: state.desiredFingerprint ?? panic("No fingerprint"),
        indexId: state.desiredIndexId ?? panic("No index"),
        status: "append_committed" as const,
        appendStartedAt: committedAt,
        appendCommittedAt: committedAt,
        appendPublishBarrierAt: sql`clock_timestamp() - interval '1 second'`,
        appendRequestRevisionCount: 1,
        expectedDocumentCount: 1,
      };
    }),
  );
};

const QUEUED_ENGINE = {
  publishOnAccept: false,
  duplicate: false,
} as const satisfies IngestBehavior;

describe("the proof drain converges recorded acceptances", () => {
  test("an append cycle only records; a process that stops after the record leaves the revision for the drain, which applies it once the engine published it", async () => {
    const entityIds = await seedEntities(1);
    const harness = freshHarness();
    const appended = await appendCycle(harness, entityIds, QUEUED_ENGINE);
    expect(appended).toMatchObject({ status: "completed", accepted: 1 });
    expect(await statusesOf(entityIds)).toEqual(["append_committed"]);
    // A drain before the barrier and before publication, or by a restarted
    // process, decides nothing.
    expect(await drain(harness, entityIds)).toMatchObject({
      status: "idle",
      claimed: 0,
    });
    const restarted = {
      ...harness,
      log: createCorpusProjectionPublicationLog(),
    };
    expect(await drain(restarted, entityIds)).toMatchObject({
      status: "idle",
      claimed: 0,
    });
    // The engine's commit timer publishes; the barrier is still ahead. The
    // acceptance is moved a second back, so no reading shares its
    // millisecond.
    publishAccepted(harness);
    await acceptedAgo(entityIds, 1000);
    // The restarted process, with only its own readings, applies it.
    expect(await drain(restarted, entityIds)).toMatchObject({
      status: "idle",
      claimed: 1,
      applied: 1,
    });
    expect(await statusesOf(entityIds)).toEqual(["applied"]);
    expect((await drain(restarted, entityIds)).claimed).toBe(0);
    expect(
      (await appendCycle(harness, entityIds, QUEUED_ENGINE)).reserved,
    ).toBe(0);
  });

  test("a write-ahead log lost before publication waits however late until the engine's positions prove it final, is retired uncharged, and the entity is appended and applied again", async () => {
    const entityIds = await seedEntities(1);
    const harness = freshHarness();
    await appendCycle(harness, entityIds, QUEUED_ENGINE);
    // Past the barrier, and a week past it, the shard still lags: the
    // documents may yet publish.
    for (const agoMs of [PUBLISH_DELAY_MS + 1000, 7 * 24 * 60 * 60_000]) {
      await acceptedAgo(entityIds, agoMs);
      expect(await drain(harness, entityIds)).toMatchObject({
        claimed: 1,
        waiting: 1,
        retired: 0,
      });
    }
    // The shard is lost with its log: nothing of it will ever publish.
    loseUnpublished(harness.engine);
    expect(await drain(harness, entityIds)).toMatchObject({
      claimed: 1,
      waiting: 0,
      retired: 1,
    });
    expect(await statusesOf(entityIds)).toEqual(["cleanup_pending"]);
    const [state] = await readStates(entityIds);
    expect(state?.workStatus).toBe("retry_scheduled");

    // Its cleanup, step by step as the lifecycle guard admits it.
    const retiredRevisions = inArray(
      corpusIndexProjectionIntents.entityId,
      entityIds,
    );
    for (const set of [
      {
        status: "cleanup_started",
        leaseToken: sql`gen_random_uuid()`,
        leaseExpiresAt: sql`clock_timestamp() + interval '1 hour'`,
        cleanupStartedAt: sql`${corpusIndexProjectionIntents.cleanupNotBefore}`,
        cleanupAttempts: sql`${corpusIndexProjectionIntents.cleanupAttempts} + 1`,
      },
      {
        status: "cleanup_committed",
        deleteOpstamp: 1n,
        deleteTaskCreatedAt: sql`${corpusIndexProjectionIntents.cleanupNotBefore}`,
      },
      {
        status: "settled",
        leaseToken: null,
        leaseExpiresAt: null,
        settledAt: sql`${corpusIndexProjectionIntents.cleanupNotBefore}`,
      },
    ] as const) {
      // db-await-in-loop: each step is the next transition of one revision
      await db
        .update(corpusIndexProjectionIntents)
        .set(set)
        .where(retiredRevisions);
    }
    await db
      .update(corpusIndexProjectionStates)
      .set({ retryNotBefore: new Date(0) })
      .where(inArray(corpusIndexProjectionStates.entityId, entityIds));
    const retried = await appendCycle(harness, entityIds, QUEUED_ENGINE);
    expect(retried).toMatchObject({ reserved: 1, accepted: 1 });
    publishAccepted(harness);
    await acceptedAgo(entityIds, PUBLISH_DELAY_MS + 1000);
    expect(await drain(harness, entityIds)).toMatchObject({ applied: 1 });
    expect(await statusesOf(entityIds)).toEqual(["applied", "settled"]);
  });

  test("a request the engine delivered twice counts in excess and is retired at once, never applied, whatever the positions say", async () => {
    const entityIds = await seedEntities(1);
    const harness = freshHarness();
    await appendCycle(harness, entityIds, {
      publishOnAccept: true,
      duplicate: true,
    });
    await acceptedAgo(entityIds, PUBLISH_DELAY_MS + 1000);
    const drained = await drain(harness, entityIds, unknownShardPositions);
    expect(drained).toMatchObject({ applied: 0, waiting: 0, retired: 1 });
    expect(drained.publicationUnknown).toEqual([
      await desiredIndexOf(entityIds.at(0) ?? panic("No entity")),
    ]);
    expect(await statusesOf(entityIds)).toEqual(["cleanup_pending"]);
    const [state] = await readStates(entityIds);
    expect(state?.appliedRevision).toBeNull();
  });

  test("one drain pages past a full census and past revisions still awaiting publication", async () => {
    const waitingIds = await seedEntities(
      CORPUS_PROJECTION_PROOF_CYCLE_MAX_REVISIONS,
    );
    const provableIds = await seedEntities(1);
    const harness = freshHarness();
    await insertProvableRevisions(harness, waitingIds);
    // The head of the walk is past its barrier but still written to the live
    // shard, unpublished, so nothing proves it final.
    for (const intent of await readIntents(waitingIds)) {
      const count =
        harness.engine.published.get(intent.id) ?? panic("Nothing inserted");
      harness.engine.published.delete(intent.id);
      writeUnpublished(harness.engine, intent.id, count);
    }
    await insertProvableRevisions(harness, provableIds);
    const drained = await drain(harness, [...waitingIds, ...provableIds]);
    expect(drained).toMatchObject({
      status: "idle",
      passes: 2,
      claimed: CORPUS_PROJECTION_PROOF_CYCLE_MAX_REVISIONS + 1,
      waiting: CORPUS_PROJECTION_PROOF_CYCLE_MAX_REVISIONS,
      applied: 1,
    });
    expect(await statusesOf(provableIds)).toEqual(["applied"]);
  });

  test("a failed census stops only its own index's walk, settles nothing there, and is reported; the next drain recovers", async () => {
    const [seededFirst, seededSecond] = await seedEntities(2);
    const first = seededFirst ?? panic("Expected two entities");
    const second = seededSecond ?? panic("Expected two entities");
    const harness = freshHarness();
    await insertProvableRevisions(harness, [first]);
    await insertProvableRevisions(harness, [second], "legislation_v2_rotation");
    const failing = await desiredIndexOf(first);
    harness.engine.censusOutages.set(failing, 1);
    const drained = await drain(harness, [first, second]);
    expect(drained).toMatchObject({ status: "idle", applied: 1 });
    expect(
      drained.censusFailures.map(({ indexId, claimed }) => ({
        indexId,
        claimed,
      })),
    ).toEqual([{ indexId: failing, claimed: 1 }]);
    expect(await statusesOf([first])).toEqual(["append_committed"]);
    expect(await statusesOf([second])).toEqual(["applied"]);

    expect(await drain(harness, [first, second])).toMatchObject({
      applied: 1,
      censusFailures: [],
    });
    expect(await statusesOf([first, second])).toEqual(["applied", "applied"]);
  });
});

describe("a route's reservation backlog", () => {
  const backlogOf = async (indexId: string) =>
    await db.transaction(
      async (tx) =>
        await readCorpusProjectionRouteBacklogTx(asTestRaw<Transaction>(tx), {
          ...TARGET,
          indexId,
        }),
    );
  /** What a reservation of the route would take now, rolled back. */
  const reservableOn = async (indexId: string) => {
    let reservable = 0;
    await survive(
      async () =>
        await db.transaction(async (tx) => {
          reservable = (
            await reserveCorpusProjectionIntentsTx(asTestRaw<Transaction>(tx), {
              ...TARGET,
              scope: { type: "route", indexId },
              limit: 16,
              leaseMs: 60_000,
            })
          ).length;
          throw new SimulatedCrash({ message: "roll the probe back" });
        }),
    );
    return reservable;
  };

  test("keeps the reservation head beyond the counted prefix and reads idle only when reservation does", async () => {
    const entityIds = await seedEntities(33);
    const last = entityIds.at(-1) ?? panic("No entity past the prefix");
    const indexId = await desiredIndexOf(last);
    // Other suites' entities share the route; settle them out of the queue.
    await db
      .update(corpusIndexProjectionStates)
      .set({
        workStatus: "retry_scheduled",
        retryNotBefore: sql`clock_timestamp() + interval '1 day'`,
        failureAttempts: 0,
        lastFailureKind: "append_transient",
        lastFailureMessage: "held out of the backlog test",
      })
      .where(
        and(
          eq(corpusIndexProjectionStates.desiredIndexId, indexId),
          sql`${corpusIndexProjectionStates.entityId} NOT IN (${sql.join(
            entityIds.map((entityId) => sql`${entityId}`),
            sql`, `,
          )})`,
        ),
      );
    const older = entityIds.slice(0, -1);
    const firstAt = new Date("2020-01-01T00:00:00Z");
    const lastAt = new Date(firstAt.getTime() + 1000);
    await db
      .update(corpusIndexProjectionStates)
      .set({ updatedAt: firstAt })
      .where(inArray(corpusIndexProjectionStates.entityId, older));
    await db
      .update(corpusIndexProjectionStates)
      .set({ updatedAt: lastAt })
      .where(eq(corpusIndexProjectionStates.entityId, last));
    expect(await backlogOf(indexId)).toMatchObject({
      runnableSinceMs: firstAt.getTime(),
      statistics: {
        indexId,
        dueExamined: 1,
        intentGateRejected: 0,
        capped: false,
      },
    });
    const harness = freshHarness();
    await insertProvableRevisions(harness, older);
    expect(await reservableOn(indexId)).toBe(1);
    const measured = await backlogOf(indexId);
    expect(measured).toMatchObject({
      runnableSinceMs: lastAt.getTime(),
      statistics: {
        indexId,
        dueExamined: 32,
        intentGateRejected: 32,
        capped: true,
      },
    });
    expect(measured.statistics.exactMs).toBeGreaterThanOrEqual(0);

    await appendCycle(harness, [last], QUEUED_ENGINE);
    // Every due entity was accepted and is awaiting proof.
    expect(await reservableOn(indexId)).toBe(0);
    expect(await backlogOf(indexId)).toMatchObject({
      runnableSinceMs: null,
      statistics: { dueExamined: 32, intentGateRejected: 32, capped: true },
    });

    // A re-projection of an entity whose accepted copy awaits proof is held
    // too: no second copy is appended while the first may still publish.
    await db
      .update(corpusIndexProjectionStates)
      .set({
        desiredEpoch: sql`${corpusIndexProjectionStates.desiredEpoch} + 1`,
        updatedAt: sql`clock_timestamp() - interval '1 second'`,
      })
      .where(inArray(corpusIndexProjectionStates.entityId, entityIds));
    expect(await reservableOn(indexId)).toBe(0);
    expect((await backlogOf(indexId)).runnableSinceMs).toBeNull();
  });
});

describe("the single proof pass the offline build runs", () => {
  test("rotates over indexes, so one whose census keeps failing holds no other back and recovers when the engine does", async () => {
    const [seededFirst, seededSecond] = await seedEntities(2);
    const first = seededFirst ?? panic("Expected two entities");
    const second = seededSecond ?? panic("Expected two entities");
    const harness = freshHarness();
    await insertProvableRevisions(harness, [first]);
    await insertProvableRevisions(harness, [second], "legislation_v2_rotation");
    const failing = await desiredIndexOf(first);
    expect(failing < "legislation_v2_rotation").toBe(true);
    harness.engine.censusOutages.set(failing, 2);
    const pass = async (afterIndexId: string | null) =>
      await executeCorpusProjectionProofCycle({
        runInTransaction: transactionRunner(harness),
        client: engineClient(harness, PROVER_ENGINE),
        log: harness.log,
        ...TARGET,
        scope: {
          type: "subjects",
          entityIds: [first, second].map(toLegislationId),
        },
        afterIndexId,
      });

    const one = await pass(null);
    expect(one).toMatchObject({ status: "census_failed", indexId: failing });
    const two = await pass(one.afterIndexId);
    expect(two).toMatchObject({
      status: "proved",
      indexId: "legislation_v2_rotation",
      applied: 1,
    });
    const three = await pass(two.afterIndexId);
    expect(three).toMatchObject({ status: "census_failed", indexId: failing });
    expect(await statusesOf([first])).toEqual(["append_committed"]);
    const four = await pass(three.afterIndexId);
    expect(four).toMatchObject({
      status: "proved",
      indexId: failing,
      applied: 1,
    });
    expect(await statusesOf([first, second])).toEqual(["applied", "applied"]);
  });
});

const MIGRATION_DIRECTORY = new URL("../../../drizzle/", import.meta.url);

const migrationStatements = async (name: string) =>
  (await Bun.file(new URL(`${name}/migration.sql`, MIGRATION_DIRECTORY)).text())
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter((statement) =>
      /^(?:--[^\n]*\n\s*)*(?:ALTER|SET)\b/u.test(statement),
    );

/** One row in each status, written in the shapes the previous check admits. */
const insertRowInEveryStatus = async (entityIds: readonly string[]) => {
  const at = "2026-07-01T00:00:00Z";
  const shapes = [
    `'reserved', gen_random_uuid(), '${at}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL`,
    `'append_started', gen_random_uuid(), '${at}', '${at}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL`,
    // Inside an older writer's apply transaction: lease held, no barrier.
    `'append_committed', gen_random_uuid(), '${at}', '${at}', '${at}', 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL`,
    `'applied', NULL, NULL, '${at}', '${at}', 1, '${at}', NULL, NULL, NULL, NULL, NULL, NULL`,
    `'cleanup_pending', NULL, NULL, '${at}', '${at}', 1, NULL, '${at}', '${at}', NULL, NULL, NULL, NULL`,
    `'cleanup_started', gen_random_uuid(), '${at}', '${at}', NULL, NULL, NULL, '${at}', '${at}', '${at}', NULL, NULL, NULL`,
    `'cleanup_committed', gen_random_uuid(), '${at}', '${at}', NULL, NULL, NULL, '${at}', '${at}', '${at}', 1, '${at}', NULL`,
    `'cleanup_stalled', NULL, NULL, '${at}', NULL, NULL, NULL, '${at}', '${at}', '${at}', 1, '${at}', NULL`,
    `'settled', NULL, NULL, '${at}', NULL, NULL, NULL, '${at}', '${at}', '${at}', 1, '${at}', '${at}'`,
  ];
  for (const [index, shape] of shapes.entries()) {
    const entityId = entityIds.at(index) ?? panic("Not enough entities");
    await db.execute(
      sql.raw(`
        INSERT INTO corpus_index_projection_intents
          (id, family, generation, entity_id, epoch, fingerprint, index_id,
           status, lease_token, lease_expires_at, append_started_at,
           append_committed_at, expected_document_count, applied_at,
           append_publish_barrier_at, cleanup_not_before, cleanup_started_at,
           delete_opstamp, delete_task_created_at, settled_at)
        VALUES
          (gen_random_uuid(), '${TARGET.family}', '${TARGET.generation}',
           '${entityId}', 1, lpad('${index}', 64, '0'), 'legislation_v2_cze',
           ${shape})
      `),
    );
  }
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id,
         status, cancelled_at)
      VALUES
        (gen_random_uuid(), '${TARGET.family}', '${TARGET.generation}',
         '${entityIds.at(shapes.length) ?? panic("Not enough entities")}', 1,
         lpad('9', 64, '0'), 'legislation_v2_cze', 'cancelled', '${at}')
    `),
  );
};

describe("the migration over a database at the previous shape", () => {
  test("admits every existing row and an older writer's apply transaction, keeps the reservation arbiter, and carries the new transitions", async () => {
    for (const statement of await migrationStatements(
      "20261003123500_corpus_projection_cleanup_reissue",
    )) {
      if (
        statement.includes('"corpus_index_projection_intents_status_shape"')
      ) {
        await db.execute(sql.raw(statement));
      }
    }
    await insertRowInEveryStatus(await seedEntities(10));
    const olderWriter = await startAppend();

    for (const statement of await migrationStatements(
      "20261114190000_corpus_projection_durable_commit",
    )) {
      await db.execute(sql.raw(statement));
    }
    await db.execute(
      sql`ALTER TABLE corpus_index_projection_intents VALIDATE CONSTRAINT corpus_index_projection_intents_status_shape`,
    );

    // An older writer records the acceptance and applies it in one
    // transaction, holding its lease and storing no barrier.
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE corpus_index_projection_intents
        SET status = 'append_committed', expected_document_count = 2,
            append_committed_at = clock_timestamp()
        WHERE id = ${olderWriter.intentId}
      `);
      await tx.execute(sql`
        UPDATE corpus_index_projection_intents
        SET status = 'applied', applied_at = clock_timestamp(),
            lease_token = NULL, lease_expires_at = NULL
        WHERE id = ${olderWriter.intentId}
      `);
    });
    expect((await intentRow(olderWriter)).status).toBe("applied");

    // Reservation keeps its ON CONFLICT arbiter, and the new transitions run.
    const fixture = await startAppend();
    await recordAccepted(fixture);
    expect(
      await proveAt(fixture, {
        documents: 2,
        testNow: await barrierOf(fixture),
      }),
    ).toMatchObject({
      status: "applied",
    });
  });
});
