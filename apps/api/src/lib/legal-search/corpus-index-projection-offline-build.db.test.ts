import { panic, Result, TaggedError } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { dbClock } from "@stll/test-kit/db";
import { Temporal } from "@stll/time";

import {
  CORPUS_SCHEMA_LANE,
  runUnderCorpusSchemaLane,
} from "@/api/db/corpus-schema-lane";
import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisions,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { zstdCompress } from "@/api/lib/compression";
import {
  type CorpusIndexClient,
  CorpusIndexError,
} from "@/api/lib/legal-search/corpus-index-client";
import type { CorpusIndexConfig } from "@/api/lib/legal-search/corpus-index-config";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexConfigFromManifest,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { recoverExpiredCorpusProjectionIntentsTx } from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import {
  CORPUS_INDEX_OFFLINE_REQUEST_MAX_REVISIONS,
  type CorpusIndexIntentStatus,
  requireCorpusIndexProjectionAppendRequestCap,
} from "@/api/lib/legal-search/corpus-index-projection-contract";
import { deriveCorpusIndexProjectionDescriptor } from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import {
  advanceCorpusProjectionDesiredStateTx,
  legislationProjectionInputFromCanonical,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { executeCorpusProjectionAppendCycle } from "@/api/lib/legal-search/corpus-index-projection-executor";
import { readReservedCorpusProjectionMaterialsTx } from "@/api/lib/legal-search/corpus-index-projection-materials";
import {
  buildCorpusProjectionRouteOffline,
  CORPUS_PROJECTION_OFFLINE_CANONICAL_MISMATCH_PAGE_LIMIT,
  CORPUS_PROJECTION_OFFLINE_PROGRESS_REPORT_MS,
  type CorpusProjectionOfflineAdmission,
  type CorpusProjectionOfflineBuildLock,
  type CorpusProjectionOfflineBuildLockHold,
  type CorpusProjectionOfflineBuildOutcome,
  type CorpusProjectionOfflineBuildProgress,
  type CorpusProjectionOfflineDelivery,
  type CorpusProjectionOfflineDeliveryOutcome,
  type CorpusProjectionOfflineShard,
  type CorpusProjectionOfflineWorkUnit,
  requireFreshReadCommittedStartTx,
} from "@/api/lib/legal-search/corpus-index-projection-offline-build";
import {
  CORPUS_PROJECTION_OFFLINE_DEFAULT_INGEST_BYTES_PER_SECOND,
  CORPUS_PROJECTION_OFFLINE_DEFAULT_MAX_SHARD_BYTES,
  CORPUS_PROJECTION_OFFLINE_FIRST_PAGE_REVISIONS,
  type CorpusProjectionOfflineBuildPolicy,
  planCorpusProjectionOfflineBuild,
} from "@/api/lib/legal-search/corpus-index-projection-offline-plan";
import { executeCorpusProjectionProofCycle } from "@/api/lib/legal-search/corpus-index-projection-prover";
import { createCorpusProjectionPublicationLog } from "@/api/lib/legal-search/corpus-index-projection-publication";
import {
  CORPUS_PROJECTION_OFFLINE_INDEXER_END_MARGIN_MS,
  CORPUS_PROJECTION_OFFLINE_START_WINDOW_MS,
} from "@/api/lib/legal-search/corpus-index-projection-publish-fence";
import {
  type CorpusProjectionMismatchRederivation,
  loadCorpusProjectionPayload,
  rederiveMismatchedCorpusProjectionDesiredStates,
  settleRejectedCorpusProjectionMaterials,
} from "@/api/lib/legal-search/corpus-index-projection-revision-block";
import {
  CORPUS_PROJECTION_APPEND_UNKNOWN_ATTEMPT_LIMIT,
  CORPUS_PROJECTION_OFFLINE_LONE_KILL_MESSAGE,
  type CorpusProjectionIntentLease,
  readCorpusProjectionOfflineRequestCapsTx,
  reserveCorpusProjectionIntentsTx,
  startCorpusProjectionAppendBatchTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { corpusMemberDigest } from "@/api/lib/legal-search/corpus-pack";
import { CORPUS_PROJECTION_SHARD_PHASES } from "@/api/lib/legal-search/corpus-projection-shard-timer";
import * as reads from "@/api/lib/legal-search/corpus-reads";
import {
  corpusTombstoneReaderForTx,
  writeCaseLawRedactionTombstonesTx,
} from "@/api/lib/legal-search/corpus-tombstones";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";
import * as s3 from "@/api/lib/s3";
import { committedIngest } from "@/api/tests/helpers/corpus-index-ingest-outcome";
import { unpacedCorpusProjectionAppendPacer } from "@/api/tests/helpers/corpus-projection-append-pacer";
import { corpusProjectionLegacyFixture } from "@/api/tests/helpers/corpus-projection-legacy-fixture";
import { caughtUpShardPositions } from "@/api/tests/helpers/corpus-projection-publication";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import {
  type DriverTransaction,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * The offline route build as a whole, against real projection rows and a
 * fake offline indexer whose behaviour follows the engine facts the offline
 * indexer contract tests pin: a run publishes whole splits, so a kill before
 * its publish leaves nothing and a kill after it leaves every document; a
 * strict rejection drops a document whatever the exit code; and a path the
 * indexer has finished is skipped whatever it holds. A process death can
 * land on any transaction or around a delivery, and a later run converges
 * what it left with no manual step.
 */

const TARGET = {
  family: "legislation",
  generation: "legislation_v2",
} as const;
const MANIFEST = CORPUS_INDEX_MANIFESTS.legislation_v2;
const SOURCE_ID = toSafeId<"legislationSource">(
  "0198e331-e578-7000-8000-0000000008f2",
);
const ENTITIES = 6;
const SHARD_REVISIONS = 2;

const POLICY = {
  slots: 1,
  ingestBytesPerSecond:
    CORPUS_PROJECTION_OFFLINE_DEFAULT_INGEST_BYTES_PER_SECOND,
  maxShardBytes: CORPUS_PROJECTION_OFFLINE_DEFAULT_MAX_SHARD_BYTES,
  maxShardRevisions: SHARD_REVISIONS,
  fillWindowMs: 60_000,
  closeAllowanceMs: 30_000,
  proofAllowanceMs: 60_000,
  payloadReadConcurrency: 2,
  retryDelayMs: 1000,
  payloadRetryLimit: 3,
} satisfies CorpusProjectionOfflineBuildPolicy;
const PLAN = planCorpusProjectionOfflineBuild(MANIFEST, POLICY);
/** Long enough for every shard of a model and its proof. */
const RUN_MS = PLAN.stopReservingBeforeMs + 4 * 60 * 60_000;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let shardDirectory: string;
let nextDocument = 1;

/**
 * The guard functions and triggers production runs on the projection tables,
 * from the real migrations: the test database is pushed from the schema,
 * which carries the checks but no triggers.
 */
const { installProjectionDdl } = corpusProjectionLegacyFixture(() => db);

/** A process death at one exact point; nothing after it runs. */
class SimulatedCrash extends TaggedError("SimulatedCrash")<{
  message: string;
}> {}

/**
 * How the fake indexer treats one shard:
 * - `ingest`: publishes every document, exits zero;
 * - `reject`: drops one document of the first revision, exits zero or not;
 * - `kill_before_publish` / `kill_after_publish`: killed at the deadline,
 *   with none or all of its split published;
 * - `refuse`: the shard reached the indexer after its kill deadline;
 * - `empty`: the indexer failed on what the file held and published nothing;
 * - `broken`: the indexer could not run (an engine outage), published nothing;
 * - `throw`: the caller's delivery rejected, its indexer possibly running;
 * - `crash_before` / `crash_after_publish`: the batch process dies while
 *   the shard is delivered, before the indexer ran or after it published.
 */
type Delivery =
  | "ingest"
  | { reject: { exitCode: 0 | 1 } }
  | "kill_before_publish"
  | "kill_after_publish"
  | "refuse"
  | "empty"
  | "broken"
  | "throw"
  | "crash_before"
  | "crash_after_publish"
  /** Publishes everything, but only just inside the budget it was handed. */
  | "ingest_slow";

type CrashPoint =
  | { type: "none" }
  | { type: "transaction"; index: number; phase: "before" | "rollback" };

type Model = {
  entityIds: string[];
  offsetMs: number;
  /** Documents the engine holds per revision. */
  published: Map<string, number>;
  /** Paths the indexer finished: it never reads one again. */
  finishedPaths: Set<string>;
  shards: CorpusProjectionOfflineShard[];
  crash: CrashPoint;
  transactions: number;
  lockHeld: boolean;
  /**
   * Entities whose revision keeps any run it is in from publishing, as a
   * document the engine cannot index might.
   */
  poisoned: Set<string>;
  /** The shard size of the run in progress. */
  maxShardRevisions: number;
  /** Every delivery: how many revisions, and whether a poisoned one. */
  deliveries: { revisions: number; poisoned: boolean }[];
  reached: Set<CorpusIndexIntentStatus>;
  /** Every transaction opens in repeatable read, as a misconfigured caller's. */
  repeatableRead: boolean;
  /**
   * After the first transaction that leaves a revision reserved, its entity
   * switches to single delivery, as a retirement of a shared delivery does.
   */
  switchToSingleAfterReserve: boolean;
  switchedToSingle: string | null;
  /** The process died: its clock stops, it sleeps no more. */
  dead: boolean;
  /** Inside one request's start admission: transactions there are starts. */
  inStartAdmission: boolean;
  /** Start transactions of the run so far, across its requests. */
  startTransactions: number;
  /** The process dies right before the start transaction of this index. */
  dieBeforeStartTransaction: number | null;
  /** The start transaction of this index waits this long first. */
  holdStartTransaction: { index: number; ms: number } | null;
  /** When the run let go of its route lock, on the run's clock. */
  lockReleasedAt: Date | null;
  /** Entities whose revision keeps every run it is in from ending. */
  hanging: Set<string>;
  /** Entities whose revision is far larger than the others'. */
  large: Set<string>;
  /** Each lock check waits the next of these first, as a busy host might. */
  stillHeldDelaysMs: number[];
  /**
   * The clock shards are timed by: a millisecond for every reading, so each
   * phase entered takes some, and the cost below of each scripted wait.
   */
  phaseClockMs: number;
};

/** What each wait costs on the phase clock: far apart, so none passes for another. */
const PHASE_COST_MS = {
  transaction: 100,
  admission: 10_000,
  payload: 1_000_000,
  delivery: 100_000_000,
} as const;

const crashIf = (model: Model, matches: boolean, at: string) => {
  if (matches) {
    model.crash = { type: "none" };
    model.dead = true;
    throw new SimulatedCrash({ message: `process died at ${at}` });
  }
};

const transactionRunner =
  (model: Model) =>
  async <TResult>(
    operation: (tx: Transaction) => Promise<TResult>,
  ): Promise<TResult> => {
    const index = model.transactions;
    model.transactions += 1;
    model.phaseClockMs += PHASE_COST_MS.transaction;
    const { crash } = model;
    const dies = crash.type === "transaction" && crash.index === index;
    crashIf(model, dies && crash.phase === "before", `transaction ${index}`);
    const start = model.inStartAdmission ? model.startTransactions : null;
    if (start !== null) {
      model.startTransactions += 1;
      crashIf(
        model,
        model.dieBeforeStartTransaction === start,
        `before start transaction ${start}`,
      );
    }
    // Production's boundary (`createIngestionDb`): every transaction holds
    // the corpus schema lane shared before the work runs.
    const value = await runUnderCorpusSchemaLane({
      database: {
        transaction: async <TValue>(
          fn: (tx: DriverTransaction) => Promise<TValue>,
        ) =>
          await db.transaction(
            fn,
            model.repeatableRead
              ? { isolationLevel: "repeatable read" }
              : undefined,
          ),
      },
      work: async (tx) => {
        const result = await operation(testTransaction(tx));
        crashIf(model, dies, `commit of transaction ${index}`);
        return result;
      },
    });
    // The next start transaction is held back: its statement instant, read
    // before it opens, falls that much later.
    if (start !== null && model.holdStartTransaction?.index === start + 1) {
      model.offsetMs += model.holdStartTransaction.ms;
    }
    if (model.switchToSingleAfterReserve) {
      const reserved = await entityIn(model, "reserved");
      if (reserved !== undefined) {
        model.switchToSingleAfterReserve = false;
        model.switchedToSingle = reserved;
        await db.execute(
          sql`UPDATE ${corpusIndexProjectionStates}
            SET append_request_cap = 1
            WHERE entity_id = ${reserved}`,
        );
      }
    }
    return value;
  };

/** The database clock moved ahead by the model's virtual offset. */
const now = async (model: Model) => {
  const row = (
    await db.execute<{ ms: number }>(
      sql`SELECT (extract(epoch FROM ${dbClock.fromNow(model.offsetMs)}) * 1000)::float8 AS ms`,
    )
  ).rows.at(0);
  return new Date(row?.ms ?? panic("The database returned no clock"));
};

const seedEntities = async (count: number) => {
  const rows = Array.from({ length: count }, () => {
    const index = nextDocument;
    nextDocument += 1;
    return {
      id: toSafeId<"legislationDocument">(
        `0198e331-e578-7000-8002-${String(index).padStart(12, "0")}`,
      ),
      sourceId: SOURCE_ID,
      eli: `eli/cz/sb/2018/${index}`,
      title: `Act ${index}`,
      country: "CZE",
      language: "cs",
      documentType: "act",
      status: "current",
      effectiveDate: "2018-01-01",
      versionValidFrom: "2018-01-01",
      versionValidTo: null,
      contentHash: "d".repeat(64),
      textS3Key: `test-corpus/offline-build/${index}`,
      projectionEpoch: 1n,
    };
  });
  await db.insert(legislationDocuments).values(rows);
  await db.insert(corpusIndexProjectionStates).values(
    rows.map((row) => {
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
        desiredEpoch: 1n,
        desiredFingerprint: descriptor.fingerprint,
        desiredIndexId: descriptor.indexId,
      };
    }),
  );
  return rows.map(({ id }) => String(id));
};

const readIntents = async (entityIds: readonly string[]) =>
  await db
    .select({
      id: corpusIndexProjectionIntents.id,
      entityId: corpusIndexProjectionIntents.entityId,
      status: corpusIndexProjectionIntents.status,
      appendDelivery: corpusIndexProjectionIntents.appendDelivery,
      leaseToken: corpusIndexProjectionIntents.leaseToken,
      expectedDocumentCount: corpusIndexProjectionIntents.expectedDocumentCount,
      appendPublishBarrierAt:
        corpusIndexProjectionIntents.appendPublishBarrierAt,
      appendFault: corpusIndexProjectionIntents.appendFault,
      epoch: corpusIndexProjectionIntents.epoch,
      fingerprint: corpusIndexProjectionIntents.fingerprint,
      indexId: corpusIndexProjectionIntents.indexId,
    })
    .from(corpusIndexProjectionIntents)
    .where(inArray(corpusIndexProjectionIntents.entityId, [...entityIds]));

const readStates = async (entityIds: readonly string[]) =>
  await db
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      desiredAction: corpusIndexProjectionStates.desiredAction,
      appliedRevision: corpusIndexProjectionStates.appliedRevision,
      appendRequestCap: corpusIndexProjectionStates.appendRequestCap,
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
    })
    .from(corpusIndexProjectionStates)
    .where(inArray(corpusIndexProjectionStates.entityId, [...entityIds]));

const readDesired = async (entityIds: readonly string[]) =>
  await db
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      desiredAction: corpusIndexProjectionStates.desiredAction,
      desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
      desiredFingerprint: corpusIndexProjectionStates.desiredFingerprint,
      workStatus: corpusIndexProjectionStates.workStatus,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
    })
    .from(corpusIndexProjectionStates)
    .where(inArray(corpusIndexProjectionStates.entityId, [...entityIds]));

/**
 * Write canonical content under the desired states without moving them, as a
 * writer that skipped its desired-state sync would: "e" disagrees with every
 * seeded desired state, "d" is what they were derived from.
 */
const setCanonicalContent = async (
  entityIds: readonly string[],
  content: "d" | "e",
) => {
  await db
    .update(legislationDocuments)
    .set({ contentHash: content.repeat(64) })
    .where(
      inArray(
        legislationDocuments.id,
        entityIds.map((id) => toSafeId<"legislationDocument">(id)),
      ),
    );
};

/** One projection revision per document line of a shard file. */
const linesOf = async (shard: CorpusProjectionOfflineShard) =>
  (await readFile(shard.path, "utf-8"))
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      const revision =
        typeof parsed === "object" && parsed !== null
          ? Reflect.get(parsed, "projection_revision")
          : undefined;
      return typeof revision === "string"
        ? revision
        : panic("A shard line has no projection revision");
    });

const advanceTo = (model: Model, at: Date, from: Date) => {
  model.offsetMs += Math.max(0, at.getTime() - from.getTime());
};

/**
 * The fake indexer. Before it reads a byte it checks what the run promised:
 * every line belongs to a revision started offline, and no entity in the file
 * was isolated into single requests.
 */
const deliverer =
  (
    model: Model,
    deliveries: Delivery[],
    onDelivery?: () => Promise<void>,
  ): CorpusProjectionOfflineDelivery =>
  async (
    shard: CorpusProjectionOfflineShard,
  ): Promise<CorpusProjectionOfflineDeliveryOutcome> => {
    model.shards.push(shard);
    model.phaseClockMs += PHASE_COST_MS.delivery;
    // The budget was measured on the database clock at the hand-off.
    expect(shard.killAfterMs).toBeGreaterThan(0);
    expect(shard.killAfterMs).toBeLessThanOrEqual(PLAN.killBudgetMs);
    await onDelivery?.();
    const behaviour = deliveries.shift() ?? "ingest";
    const lines = await linesOf(shard);
    const revisions = [...new Set(lines)];
    const intents = await db
      .select({
        id: corpusIndexProjectionIntents.id,
        family: corpusIndexProjectionIntents.family,
        generation: corpusIndexProjectionIntents.generation,
        entityId: corpusIndexProjectionIntents.entityId,
        epoch: corpusIndexProjectionIntents.epoch,
        fingerprint: corpusIndexProjectionIntents.fingerprint,
        indexId: corpusIndexProjectionIntents.indexId,
        leaseToken: corpusIndexProjectionIntents.leaseToken,
        leaseExpiresAt: corpusIndexProjectionIntents.leaseExpiresAt,
        status: corpusIndexProjectionIntents.status,
        appendDelivery: corpusIndexProjectionIntents.appendDelivery,
        expectedDocumentCount:
          corpusIndexProjectionIntents.expectedDocumentCount,
        appendRequestCap: corpusIndexProjectionStates.appendRequestCap,
        appendRequestId: corpusIndexProjectionIntents.appendRequestId,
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
        inArray(
          corpusIndexProjectionIntents.id,
          revisions.map((revision) =>
            toSafeId<"corpusIndexProjectionIntent">(revision),
          ),
        ),
      );
    expect(intents.length).toBe(revisions.length);
    for (const intent of intents) {
      expect(intent.status).toBe("append_started");
      expect(intent.appendDelivery).toBe("offline_indexer");
      // An entity that delivers alone is never in a file with another.
      if (intents.length > 1) {
        expect(intent.appendRequestCap).toBe(512);
      }
      expect(intent.expectedDocumentCount).toBe(
        lines.filter((line) => line === intent.id).length,
      );
    }
    expect(shard.revisionCount).toBe(revisions.length);
    expect(shard.documentCount).toBe(lines.length);
    // One file is one request, within every revision's request cap, and of
    // one cap class: a revision capped to one is alone, and a revision an
    // empty delivery capped never shares a file with one capped otherwise.
    const caps = await db.transaction(
      async (tx) =>
        await readCorpusProjectionOfflineRequestCapsTx(
          testTransaction(tx),
          intents.map(
            (intent) =>
              ({
                intentId: intent.id,
                family: intent.family,
                generation: intent.generation,
                entityId: intent.entityId,
                epoch: intent.epoch,
                fingerprint: intent.fingerprint,
                indexId: intent.indexId,
                leaseToken:
                  intent.leaseToken ?? panic("Started without a lease"),
                leaseExpiresAt:
                  intent.leaseExpiresAt ?? panic("Started without a lease"),
                appendRequestCap: requireCorpusIndexProjectionAppendRequestCap(
                  intent.appendRequestCap,
                ),
              }) satisfies CorpusProjectionIntentLease,
          ),
        ),
    );
    const capValues = [...caps.values()];
    expect(shard.revisionCount).toBeLessThanOrEqual(Math.min(...capValues));
    expect(shard.revisionCount).toBeLessThanOrEqual(model.maxShardRevisions);
    expect(
      new Set(capValues.map((cap) => Math.min(cap, model.maxShardRevisions)))
        .size,
    ).toBe(1);
    if (capValues.includes(1)) {
      expect(shard.revisionCount).toBe(1);
    }
    // A file is exactly one request: every revision carries its identity,
    // and every revision that carries it is in the file.
    const requestIds = new Set(
      intents.map(({ appendRequestId }) => appendRequestId),
    );
    expect(requestIds.size).toBe(1);
    const requestId =
      intents.at(0)?.appendRequestId ?? panic("A file has no request");
    const [requestRows] = await db
      .select({ count: sql<number>`count(*)::integer` })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.appendRequestId, requestId));
    expect(requestRows?.count).toBe(revisions.length);
    const poisoned = intents.some(({ entityId }) =>
      model.poisoned.has(entityId),
    );
    model.deliveries.push({ revisions: revisions.length, poisoned });

    const startedAt = await now(model);
    /** When the run ended and how long it ran, on the run's one clock. */
    const ended = async () => {
      const endedAt = await now(model);
      return { endedAt, ranMs: endedAt.getTime() - startedAt.getTime() };
    };
    const publish = (skip: string | null) => {
      if (model.finishedPaths.has(shard.path)) {
        return;
      }
      let skipped = false;
      for (const revision of lines) {
        if (!skipped && revision === skip) {
          skipped = true;
          continue;
        }
        model.published.set(revision, (model.published.get(revision) ?? 0) + 1);
      }
      model.finishedPaths.add(shard.path);
    };
    const killed =
      async (): Promise<CorpusProjectionOfflineDeliveryOutcome> => {
        advanceTo(model, shard.killDeadline, startedAt);
        return {
          type: "killed_at_deadline",
          exitCode: 137,
          startedAt,
          ...(await ended()),
        };
      };
    model.offsetMs += 1000;
    if (intents.some(({ entityId }) => model.hanging.has(entityId))) {
      return await killed();
    }
    if (behaviour === "ingest_slow") {
      advanceTo(
        model,
        new Date(startedAt.getTime() + shard.killAfterMs - 5000),
        startedAt,
      );
      publish(null);
      return {
        type: "ingested",
        exitCode: 0,
        startedAt,
        ...(await ended()),
      };
    }
    if (poisoned) {
      // The run publishes nothing: the indexer failed on what it read.
      model.finishedPaths.add(shard.path);
      return {
        type: "failed",
        exitCode: 1,
        cause: "indexer",
        startedAt,
        ...(await ended()),
      };
    }
    if (behaviour === "ingest") {
      publish(null);
      return {
        type: "ingested",
        exitCode: 0,
        startedAt,
        ...(await ended()),
      };
    }
    if (typeof behaviour === "object") {
      publish(revisions.at(0) ?? null);
      return behaviour.reject.exitCode === 0
        ? {
            type: "ingested",
            exitCode: 0,
            startedAt,
            ...(await ended()),
          }
        : {
            type: "failed",
            exitCode: 1,
            cause: "indexer",
            startedAt,
            ...(await ended()),
          };
    }
    switch (behaviour) {
      case "kill_before_publish":
        return await killed();
      case "kill_after_publish":
        publish(null);
        return await killed();
      case "refuse":
        advanceTo(model, shard.killDeadline, startedAt);
        return { type: "deadline_passed", refusedAt: await now(model) };
      case "empty":
      case "broken":
        model.finishedPaths.add(shard.path);
        return {
          type: "failed",
          exitCode: 1,
          cause: behaviour === "empty" ? "indexer" : "infrastructure",
          startedAt,
          ...(await ended()),
        };
      case "throw":
        throw new Error("the delivery lost its connection to the indexer host");
      case "crash_before":
        model.dead = true;
        throw new SimulatedCrash({
          message: "process died before the indexer ran",
        });
      case "crash_after_publish":
        publish(null);
        model.dead = true;
        throw new SimulatedCrash({
          message: "process died after the indexer published",
        });
      default:
        behaviour satisfies never;
        return panic(`Unhandled delivery: ${String(behaviour)}`);
    }
  };

/** Move one entity's desired state to a new epoch, as a canonical change does. */
const changeDesired = async (
  entityId: string,
  action: "upsert" | "erase" = "upsert",
) => {
  await db.transaction(async (tx) => {
    const [document] = await tx
      .update(legislationDocuments)
      .set({
        projectionEpoch: sql`${legislationDocuments.projectionEpoch} + 1`,
        ...(action === "erase" ? { contentHash: null } : {}),
      })
      .where(
        eq(legislationDocuments.id, toSafeId<"legislationDocument">(entityId)),
      )
      .returning({ epoch: legislationDocuments.projectionEpoch });
    await tx
      .update(corpusIndexProjectionStates)
      .set({
        ...(action === "erase"
          ? {
              desiredAction: action,
              desiredFingerprint: null,
              desiredIndexId: null,
            }
          : {}),
        desiredEpoch: document?.epoch ?? panic("No canonical row"),
        workStatus: "eligible",
        retryNotBefore: null,
        failureAttempts: 0,
        // As the desired-state writer does: a new desire starts fresh.
        noProgressAttempts: 0,
        lastFailureKind: null,
        lastFailureMessage: null,
      })
      .where(eq(corpusIndexProjectionStates.entityId, entityId));
  });
};

/** An entity whose newest revision is in `status`, if any. */
const entityIn = async (model: Model, status: CorpusIndexIntentStatus) =>
  (await readIntents(model.entityIds)).find(
    (intent) => intent.status === status,
  )?.entityId;

const cases = corpusProjectionLegacyFixture(() => db, "case_law");
const caseTarget = { family: cases.family, generation: cases.generation };

const removeRevision = async ({ entityId, family }: Removal) => {
  if (family === "legislation") {
    await changeDesired(entityId, "erase");
    return;
  }
  const decisionId = toSafeId<"caseLawDecision">(entityId);
  await db.transaction(async (raw) => {
    const tx = testTransaction(raw);
    const [row] = await tx
      .update(caseLawDecisions)
      .set({ contentHash: null, redactedAt: sql`now()` })
      .where(eq(caseLawDecisions.id, decisionId))
      .returning({ key: caseLawDecisions.textS3Key });
    await writeCaseLawRedactionTombstonesTx(tx, {
      decisionId,
      addresses: [row?.key ?? panic("Missing key")],
    });
    await advanceCorpusProjectionDesiredStateTx(tx, cases.subjectOf(entityId));
  });
};

const phases = ["payload", "start", "delivery", "record", "prove"] as const;

type Removal = {
  family: "case_law" | "legislation";
  entityId: string;
  before: (typeof phases)[number];
};

type RunCommand = {
  removal?: Removal;
  type: "run";
  crash: CrashPoint;
  deliveries: Delivery[];
  slots: 1 | 2;
  /** Move a reserved entity's desired state just before its start. */
  changeBeforeStart: boolean;
  /** Move a started entity's desired state just before its record. */
  changeBeforeRecord: boolean;
  /** The run's shard size, when not the model's default. */
  maxShardRevisions?: number;
  /** The process dies right before the run's start transaction of this index. */
  dieBeforeStartTransaction?: number;
  /** The run's start transaction of this index waits this long first. */
  holdStartTransaction?: { index: number; ms: number };
  /** The generation starts serving right before this reservation page. */
  serveBeforeReservePage?: number;
  /** Every start admission waits this long, as a busy governor does. */
  holdStartAdmissionMs?: number;
  /** Collects the revisions of every start admission. */
  startUnits?: number[];
  /** Collects the page limit of every reservation admission. */
  reserveUnits?: number[];
  /** Collects a copy of every progress report. */
  progressReports?: CorpusProjectionOfflineBuildProgress[];
  /** Called as each shard reaches the indexer. */
  onDelivery?: () => Promise<void>;
  /** The process dies right before the run's first proof of its own. */
  dieBeforeProof?: boolean;
  /** The generation starts serving once the first request has started. */
  serveAfterStart?: boolean;
  /** The run's deadline from its start, when not the default. */
  deadlineInMs?: number;
  /**
   * The run's sleeps pass on the database clock too: a lease the sleep
   * passed has expired for the sweep.
   */
  expireLeasesOnSleep?: boolean;
  /** How mismatched desired states are re-derived; the store's own by default. */
  rederive?: CorpusProjectionMismatchRederivation;
  /** The retry delay of a held state, longer than a run where it matters. */
  retryDelayMs?: number;
  /** What the engine answers about the index's configuration; a match by default. */
  attest?: CorpusIndexClient["attestIndexConfig"];
};

/** A retry delay no run of these tests waits out by its own sleeps. */
const LONG_RETRY_MS = 24 * 60 * 60_000;

/**
 * A re-derivation that moves no state, standing in for one whose derivation
 * agrees with the desired state while the material read does not.
 */
const KEEP_DESIRED: CorpusProjectionMismatchRederivation = async (
  _run,
  leases,
) => {
  await Promise.resolve();
  return {
    reconciled: 0,
    unchanged: leases.length,
    held: 0,
    missing: 0,
    invalid: new Map(),
  };
};

type Command = RunCommand | { type: "advance"; ms: number };

/**
 * A lease the virtual clock has passed expires now, so the sweep, which
 * compares leases with the database clock, sees it.
 */
const expirePassedLeases = async (model: Model) => {
  await db
    .update(corpusIndexProjectionIntents)
    .set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
    .where(
      and(
        inArray(corpusIndexProjectionIntents.entityId, model.entityIds),
        inArray(corpusIndexProjectionIntents.status, [
          "reserved",
          "append_started",
        ]),
        // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- both sides are database instants, never a round-tripped Date
        sql`${corpusIndexProjectionIntents.leaseExpiresAt} <= ${dbClock.fromNow(model.offsetMs)}`,
      ),
    );
};

/** The session lock of one process; a dead process's session releases it. */
const lockOf = (model: Model): CorpusProjectionOfflineBuildLock => ({
  tryAcquire: async () => {
    if (model.lockHeld) {
      return null;
    }
    model.lockHeld = true;
    const hold: CorpusProjectionOfflineBuildLockHold = {
      stillHeld: async () => {
        model.offsetMs += model.stillHeldDelaysMs.shift() ?? 0;
        return model.lockHeld;
      },
      release: async () => {
        model.lockHeld = false;
        model.lockReleasedAt = await now(model);
      },
    };
    return hold;
  },
});

/**
 * An admission that admits everything at once. It moves one entity's desired
 * state at the first start or record a command asks for, and marks a start
 * admission so the transaction runner can let the process die before, or
 * hold back, the start transaction a command names.
 */
const admissionOf = (
  model: Model,
  command: RunCommand,
): CorpusProjectionOfflineAdmission => {
  let removal = command.removal;
  let changedBeforeStart = !command.changeBeforeStart;
  let changedBeforeRecord = !command.changeBeforeRecord;
  let reservePages = 0;
  return async <Value>(
    unit: CorpusProjectionOfflineWorkUnit,
    work: () => Promise<Value>,
  ): Promise<Value> => {
    model.phaseClockMs += PHASE_COST_MS.admission;
    if (removal !== undefined && unit.phase === removal.before) {
      await removeRevision(removal);
      removal = undefined;
    }
    if (unit.phase === "reserve") {
      if (command.serveBeforeReservePage === reservePages) {
        await db
          .update(corpusIndexGenerations)
          .set({ status: "serving" })
          .where(eq(corpusIndexGenerations.generation, TARGET.generation));
      }
      reservePages += 1;
      command.reserveUnits?.push(unit.revisions);
    }
    if (unit.phase === "start" && !changedBeforeStart) {
      const entity = await entityIn(model, "reserved");
      if (entity !== undefined) {
        changedBeforeStart = true;
        await changeDesired(entity);
      }
    }
    if (unit.phase === "prove" && command.dieBeforeProof === true) {
      crashIf(model, true, "before the run's own proof");
    }
    if (unit.phase === "record" && !changedBeforeRecord) {
      const entity = await entityIn(model, "append_started");
      if (entity !== undefined) {
        changedBeforeRecord = true;
        await changeDesired(entity);
      }
    }
    if (unit.phase !== "start") {
      return await work();
    }
    command.startUnits?.push(unit.revisions);
    model.offsetMs += command.holdStartAdmissionMs ?? 0;
    model.inStartAdmission = true;
    try {
      return await work();
    } finally {
      model.inStartAdmission = false;
      if (removal?.before === "delivery") {
        await removeRevision(removal);
      }
      if (command.serveAfterStart === true) {
        await db
          .update(corpusIndexGenerations)
          .set({ status: "serving" })
          .where(eq(corpusIndexGenerations.generation, TARGET.generation));
      }
    }
  };
};

const runBuild = async (
  model: Model,
  command: RunCommand,
  resumeAfter: CorpusProjectionOfflineBuildProgress["cursor"] = null,
): Promise<CorpusProjectionOfflineBuildOutcome | null> => {
  model.transactions = 0;
  model.crash = command.crash;
  model.maxShardRevisions = command.maxShardRevisions ?? SHARD_REVISIONS;
  model.dead = false;
  model.inStartAdmission = false;
  model.startTransactions = 0;
  model.dieBeforeStartTransaction = command.dieBeforeStartTransaction ?? null;
  model.holdStartTransaction = command.holdStartTransaction ?? null;
  model.lockReleasedAt = null;
  await expirePassedLeases(model);
  const deadline = new Date(
    (await now(model)).getTime() + (command.deadlineInMs ?? RUN_MS),
  );
  const indexId = await routeOf(model);
  const outcome = await Result.tryPromise({
    try: async () =>
      await buildCorpusProjectionRouteOffline({
        runInTransaction: transactionRunner(model),
        client: {
          ...engineClientOf(model),
          attestIndexConfig:
            command.attest ??
            (async () =>
              Result.ok({ status: "matching", indexUri: "ram:///model" })),
          readPublishedSplitCounts: async ({ includes }) =>
            Result.ok(
              includes(indexId)
                ? [{ indexId, publishedSplits: FAKE_PUBLISHED_SPLITS }]
                : [],
            ),
        },
        ...(command.removal?.family === "case_law" ? caseTarget : TARGET),
        indexId,
        runId: "model",
        shardDirectory,
        deadline,
        policy: {
          ...POLICY,
          slots: command.slots,
          maxShardRevisions: model.maxShardRevisions,
          retryDelayMs: command.retryDelayMs ?? POLICY.retryDelayMs,
        },
        deliver: deliverer(model, [...command.deliveries], command.onDelivery),
        lock: lockOf(model),
        admit: admissionOf(model, command),
        resumeAfter,
        ...(command.progressReports === undefined
          ? {}
          : {
              onProgress: (progress) => {
                command.progressReports?.push(structuredClone(progress));
              },
            }),
        testing: {
          clock: async () => await now(model),
          sleep: async (milliseconds) => {
            // A dead process waits for nothing.
            if (!model.dead) {
              model.offsetMs += milliseconds;
              if (command.expireLeasesOnSleep === true) {
                await expirePassedLeases(model);
              }
            }
          },
          monotonicMs: () => {
            model.phaseClockMs += 1;
            return model.phaseClockMs;
          },
          payloadReader: async (run, material, read) => {
            if (
              command.removal?.before === "payload" &&
              command.removal.entityId === material.lease.entityId
            ) {
              await removeRevision(command.removal);
            }
            if (material.family === "case_law") {
              return await loadCorpusProjectionPayload(run, material, read);
            }
            model.phaseClockMs += PHASE_COST_MS.payload;
            return Result.ok({
              text: model.large.has(material.lease.entityId)
                ? `Text of ${material.lease.entityId}. ${"Words ".repeat(4000)}`
                : `Text of ${material.lease.entityId}.`,
              ast: null,
              storedAst: { type: "absent" },
            });
          },
          ...(command.rederive === undefined
            ? {}
            : { rederive: command.rederive }),
        },
      }),
    catch: (cause) => cause,
  });
  model.crash = { type: "none" };
  if (outcome.isErr()) {
    if (!SimulatedCrash.is(outcome.error)) {
      throw outcome.error;
    }
    // The process is gone, and its session with it: the lock is free again.
    model.lockHeld = false;
    return null;
  }
  return outcome.value;
};

/** What the fake metastore reports the route publishes when a run ends. */
const FAKE_PUBLISHED_SPLITS = 3;

/**
 * The engine's census of what the fake indexer published. The indexer
 * publishes splits of its own, so no ingest shard ever lags.
 */
const engineClientOf = (model: Model) => ({
  readIngestShardPositions: caughtUpShardPositions,
  aggregate: async ({ query }: { query: string }) =>
    Result.ok({
      projection_revisions: {
        buckets: Array.from(model.published, ([key, count]) => ({
          key,
          doc_count: count,
        })).filter(
          ({ key, doc_count }) => doc_count > 0 && query.includes(`"${key}"`),
        ),
        doc_count_error_upper_bound: 0,
        sum_other_doc_count: 0,
      },
    }),
});

/**
 * Another prover than the run: the expired-lease sweep and the append
 * cycle's proof cycle over the route, once every indexer has ended, with
 * none of what the run knew in memory.
 */
const proveAsAnotherActor = async (model: Model) => {
  model.offsetMs += Math.max(PLAN.leaseMs, PLAN.endedAfterMs) + 60_000;
  await expirePassedLeases(model);
  const testNow = await now(model);
  await db.transaction(
    async (tx) =>
      await recoverExpiredCorpusProjectionIntentsTx(testTransaction(tx), {
        ...TARGET,
        limit: 128,
        testNow,
      }),
  );
  return await executeCorpusProjectionProofCycle({
    runInTransaction: transactionRunner(model),
    client: engineClientOf(model),
    log: createCorpusProjectionPublicationLog(),
    ...TARGET,
    scope: { type: "route", indexId: await routeOf(model) },
    afterIndexId: null,
    testNow: await now(model),
  });
};

const routeOf = async (model: Model) =>
  (
    await db
      .select({ indexId: corpusIndexProjectionStates.desiredIndexId })
      .from(corpusIndexProjectionStates)
      .where(
        eq(
          corpusIndexProjectionStates.entityId,
          model.entityIds.at(0) ?? panic("No entity"),
        ),
      )
  ).at(0)?.indexId ?? panic("Seeded entity has no index");

const applyCommand = async (model: Model, command: Command) => {
  switch (command.type) {
    case "run":
      await runBuild(model, command);
      return;
    case "advance":
      model.offsetMs += command.ms;
      return;
    default:
      command satisfies never;
      panic(`Unhandled model command: ${String(command)}`);
  }
};

/**
 * What must hold after every step, crash or not:
 * - every revision the engine holds has a row (a file holds only started
 *   revisions);
 * - an applied revision holds exactly its documents;
 * - a withdrawn revision holds none;
 * - a committed revision holds no lease;
 * - no entity has more than one revision in flight beside the one it serves.
 */
const assertStepInvariants = async (model: Model) => {
  const intents = await readIntents(model.entityIds);
  const states = await readStates(model.entityIds);
  const ids = new Set<string>(intents.map(({ id }) => String(id)));
  for (const revision of model.published.keys()) {
    expect(ids.has(revision)).toBe(true);
  }
  for (const intent of intents) {
    model.reached.add(intent.status);
    const published = model.published.get(intent.id) ?? 0;
    if (intent.status === "append_committed") {
      expect(intent.leaseToken).toBeNull();
      expect(intent.appendPublishBarrierAt).not.toBeNull();
    }
    if (intent.status === "withdrawn") {
      expect({ withdrawn: intent.id, published }).toEqual({
        withdrawn: intent.id,
        published: 0,
      });
    }
    if (intent.status === "applied") {
      expect({ applied: intent.id, published }).toEqual({
        applied: intent.id,
        published:
          intent.expectedDocumentCount ?? panic("Applied without a count"),
      });
    }
  }
  for (const state of states) {
    const inFlight = intents.filter(
      ({ entityId, id, status }) =>
        entityId === state.entityId &&
        id !== state.appliedRevision &&
        status !== "settled" &&
        status !== "cancelled" &&
        status !== "withdrawn",
    );
    expect(inFlight.length).toBeLessThanOrEqual(1);
  }
};

const newModel = async (entities = ENTITIES): Promise<Model> => {
  // Each model starts from an empty route: the build walks the whole route.
  await db.execute(
    sql`TRUNCATE ${corpusIndexProjectionIntents}, ${corpusIndexProjectionStates}`,
  );
  await db
    .delete(legislationDocuments)
    .where(eq(legislationDocuments.sourceId, SOURCE_ID));
  return {
    entityIds: entities === 0 ? [] : await seedEntities(entities),
    offsetMs: 0,
    published: new Map(),
    finishedPaths: new Set(),
    shards: [],
    crash: { type: "none" },
    transactions: 0,
    lockHeld: false,
    reached: new Set(),
    poisoned: new Set(),
    maxShardRevisions: SHARD_REVISIONS,
    deliveries: [],
    repeatableRead: false,
    switchToSingleAfterReserve: false,
    switchedToSingle: null,
    dead: false,
    inStartAdmission: false,
    startTransactions: 0,
    dieBeforeStartTransaction: null,
    holdStartTransaction: null,
    lockReleasedAt: null,
    hanging: new Set(),
    large: new Set(),
    phaseClockMs: 0,
    stillHeldDelaysMs: [],
  };
};

const runCommands = async (model: Model, commands: readonly Command[]) => {
  for (const command of commands) {
    await applyCommand(model, command);
    await assertStepInvariants(model);
  }
};

const QUIET_RUN = {
  type: "run",
  crash: { type: "none" },
  deliveries: [],
  slots: 1,
  changeBeforeStart: false,
  changeBeforeRecord: false,
} as const satisfies RunCommand;

/**
 * Later runs with nothing failing, until every entity is applied, blocked,
 * or was handed to the per-row path with nothing left in flight.
 */
const drain = async (model: Model) => {
  for (let round = 0; round < 6; round += 1) {
    model.offsetMs += Math.max(PLAN.leaseMs, PLAN.endedAfterMs) + 60_000;
    await runBuild(model, QUIET_RUN);
    await assertStepInvariants(model);
    const intents = await readIntents(model.entityIds);
    const states = await readStates(model.entityIds);
    const settled = states.every(
      (state) =>
        state.appliedRevision !== null ||
        state.workStatus === "blocked" ||
        (state.appendRequestCap < 512 &&
          intents.every(
            ({ entityId, status }) =>
              entityId !== state.entityId ||
              ["withdrawn", "cancelled", "settled", "cleanup_pending"].includes(
                status,
              ),
          )),
    );
    if (settled) {
      return;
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
  await installProjectionDdl(true);
  await cases.seedGeneration();
  await db.insert(corpusIndexGenerations).values({
    ...TARGET,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(MANIFEST),
    status: "building",
  });
  await db.insert(legislationSources).values({
    id: SOURCE_ID,
    adapterKey: "projection-offline-build-test",
    name: "Projection offline build test",
  });
  shardDirectory = await mkdtemp(path.join(tmpdir(), "offline-build-"));
});

afterEach(() => mock.restore());

afterAll(async () => {
  await client.close();
  await rm(shardDirectory, { recursive: true, force: true });
});

const crashPoint: fc.Arbitrary<CrashPoint> = fc.oneof(
  { weight: 1, arbitrary: fc.constant({ type: "none" } as const) },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant("transaction" as const),
      index: fc.integer({ min: 0, max: 40 }),
      phase: fc.constantFrom("before" as const, "rollback" as const),
    }),
  },
);

/** Kills, refusals and process deaths: nothing a document did. */
const crashDelivery: fc.Arbitrary<Delivery> = fc.constantFrom(
  "ingest",
  "ingest",
  "kill_before_publish",
  "kill_after_publish",
  "refuse",
  "crash_before",
  "crash_after_publish",
);

const anyDelivery: fc.Arbitrary<Delivery> = fc.oneof(
  { weight: 4, arbitrary: crashDelivery },
  {
    weight: 1,
    arbitrary: fc.record({
      reject: fc.record({ exitCode: fc.constantFrom(0 as const, 1 as const) }),
    }),
  },
);

/** Every indexer behaviour that leaves the batch process alive. */
const survivedDelivery: fc.Arbitrary<Delivery> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.constantFrom(
      "ingest" as const,
      "ingest" as const,
      "kill_before_publish" as const,
      "kill_after_publish" as const,
      "refuse" as const,
    ),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      reject: fc.record({ exitCode: fc.constantFrom(0 as const, 1 as const) }),
    }),
  },
);

const runCommand = (
  delivery: fc.Arbitrary<Delivery>,
  changes: boolean,
): fc.Arbitrary<Command> =>
  fc.record({
    type: fc.constant("run" as const),
    crash: crashPoint,
    deliveries: fc.array(delivery, { maxLength: 4 }),
    slots: fc.constantFrom(1 as const, 2 as const),
    changeBeforeStart: changes ? fc.boolean() : fc.constant(false),
    changeBeforeRecord: changes ? fc.boolean() : fc.constant(false),
  });

const advance: fc.Arbitrary<Command> = fc.record({
  type: fc.constant("advance" as const),
  ms: fc.constantFrom(1000, PLAN.killBudgetMs, PLAN.leaseMs + 1000),
});

const CLEANUP_STATUSES = new Set<CorpusIndexIntentStatus>([
  "cleanup_pending",
  "cleanup_started",
  "cleanup_committed",
  "cleanup_stalled",
  "settled",
]);

/** How many runs of a property reached each status: proof it is not vacuous. */
const tally = () => {
  const runs = new Map<CorpusIndexIntentStatus, number>();
  return {
    add: (model: Model) => {
      for (const status of model.reached) {
        runs.set(status, (runs.get(status) ?? 0) + 1);
      }
    },
    of: (status: CorpusIndexIntentStatus) => runs.get(status) ?? 0,
  };
};

describe("offline route build", () => {
  test(
    "an erasure before any offline publication check prevents application",
    async () => {
      const bytes = zstdCompress("Rozsudek jménem republiky.");
      const range = spyOn(s3, "readCorpusS3Range").mockResolvedValue(bytes);
      spyOn(Temporal.Now, "instant").mockReturnValue(Temporal.Now.instant());
      const marks = spyOn(reads, "readCorpusTombstones").mockImplementation(
        corpusTombstoneReaderForTx(db),
      );
      const packedModel = async () => {
        const model = await newModel(0);
        const packKey = `legal-corpus/packs/jurisdiction=CZE/${cases.uuid()}.stlpack`;
        const { length } = bytes;
        const member = { packKey, length, sha256: corpusMemberDigest(bytes) };
        for (const offset of [0, length]) {
          const id = cases.uuid();
          const key = formatCorpusLocation({
            type: "packed",
            offset,
            ...member,
          });
          await cases.insertCanonical(id, key);
          await cases.thisReleaseChanges(id, cases.fingerprint(1));
          model.entityIds.push(id);
        }
        marks.mockClear();
        return model;
      };
      const cycle = await executeCorpusProjectionAppendCycle({
        ...caseTarget,
        runInTransaction: transactionRunner(await packedModel()),
        client: { ingestQueuedBatch: async () => committedIngest() },
        pacer: unpacedCorpusProjectionAppendPacer(),
        scope: { type: "route", indexId: cases.indexId },
        limit: 2,
        ...POLICY,
      });
      expect(cycle.requestCount).toBe(1);
      expect(marks).toHaveBeenCalledTimes(1);
      expect(range).toHaveBeenCalledTimes(2);
      await assertProperty(
        "an erasure before any offline publication check prevents application",
        fc.asyncProperty(
          fc.constantFrom(...phases),
          fc.integer({ min: 0, max: 1 }),
          fc.constantFrom("case_law" as const, "legislation" as const),
          async (before, index, family) => {
            const model =
              family === "case_law" ? await packedModel() : await newModel(2);
            const entityId =
              model.entityIds.at(index) ?? panic("Missing entity");
            const outcome = await runBuild(model, {
              ...QUIET_RUN,
              removal: { entityId, before, family },
            });
            if (family === "case_law" && before !== "payload") {
              expect(marks).toHaveBeenCalledTimes(1);
            }
            expect(outcome).not.toBeNull();
            const states = await readStates(model.entityIds);
            expect(
              states.find((state) => state.entityId === entityId),
            ).toMatchObject({
              desiredAction: "erase",
              appliedRevision: null,
            });
            expect(
              states.filter((state) => state.appliedRevision !== null),
            ).toHaveLength(1);
            const [intent] = await readIntents([entityId]);
            if (before === "payload" || before === "start") {
              expect(intent?.status).toBe("cancelled");
              expect(
                model.published.has(intent?.id ?? panic("No intent")),
              ).toBe(false);
            } else {
              expect(
                model.published.has(intent?.id ?? panic("No intent")),
              ).toBe(true);
              expect(intent?.status).toBe("cleanup_pending");
              expect(outcome?.progress.sentToCleanup).toBe(1);
            }
          },
        ),
        {
          numRuns: 8,
          examples: phases.map((phase, i) => [phase, i % 2, "case_law"]),
        },
      );
    },
    propertyTestTimeout(60_000),
  );

  test("distinguishes current canonical mismatch from supersession, removal and a moved lease", async () => {
    const model = await newModel(4);
    const leases = await transactionRunner(model)(
      async (tx) =>
        await reserveCorpusProjectionIntentsTx(tx, {
          ...TARGET,
          limit: 4,
          leaseMs: PLAN.leaseMs,
        }),
    );
    expect(leases).toHaveLength(4);
    const [mismatch, superseded, removed, lost] = leases;
    if (
      mismatch === undefined ||
      superseded === undefined ||
      removed === undefined ||
      lost === undefined
    ) {
      panic("Expected four reserved canonical inputs");
    }
    await db
      .update(legislationDocuments)
      .set({ contentHash: "e".repeat(64) })
      .where(
        eq(
          legislationDocuments.id,
          toSafeId<"legislationDocument">(mismatch.entityId),
        ),
      );
    await changeDesired(superseded.entityId);
    await db
      .update(legislationDocuments)
      .set({ contentHash: null })
      .where(
        eq(
          legislationDocuments.id,
          toSafeId<"legislationDocument">(removed.entityId),
        ),
      );
    await db
      .update(corpusIndexProjectionIntents)
      .set({ leaseToken: "0198e331-e578-7000-8003-000000000001" })
      .where(eq(corpusIndexProjectionIntents.id, lost.intentId));
    const materials = await transactionRunner(model)(
      async (tx) =>
        await readReservedCorpusProjectionMaterialsTx(tx, { leases }),
    );
    expect(materials.ready).toEqual([]);
    expect(materials.rejected.map(({ status }) => status)).toEqual([
      "canonical_input_mismatch",
      "stale",
      "canonical_input_mismatch",
      "lease_lost",
    ]);
    expect(
      await settleRejectedCorpusProjectionMaterials({
        runInTransaction: transactionRunner(model),
        rejected: materials.rejected,
        policy: POLICY,
      }),
    ).toMatchObject({ cancelled: 3, leaseLost: 1, mismatchHeld: 0 });
    expect(
      (await readIntents(model.entityIds))
        .filter(({ status }) => status === "reserved")
        .map(({ leaseToken }) => leaseToken),
    ).toEqual(["0198e331-e578-7000-8003-000000000001"]);
    // Both mismatches were re-derived from their canonical rows: the changed
    // content is desired at a new epoch, the removed content is erased.
    const desired = new Map(
      (await readDesired([mismatch.entityId, removed.entityId])).map(
        (state) => [state.entityId, state],
      ),
    );
    expect(desired.get(mismatch.entityId)).toMatchObject({
      desiredAction: "upsert",
      desiredEpoch: mismatch.epoch + 1n,
      workStatus: "eligible",
    });
    expect(desired.get(mismatch.entityId)?.desiredFingerprint).not.toBe(
      mismatch.fingerprint,
    );
    expect(desired.get(removed.entityId)).toMatchObject({
      desiredAction: "erase",
      workStatus: "eligible",
    });
  });

  test("a rejected material is not reserved again until its inputs change or its retry is due", async () => {
    const model = await newModel(2);
    const runInTransaction = transactionRunner(model);
    const reserveAt = async (testNow: Date) =>
      await runInTransaction(
        async (tx) =>
          await reserveCorpusProjectionIntentsTx(tx, {
            ...TARGET,
            limit: 2,
            leaseMs: PLAN.leaseMs,
            testNow,
          }),
      );
    const [moved, gone] = model.entityIds;
    if (moved === undefined || gone === undefined) {
      panic("Expected two canonical inputs");
    }
    // The store's re-derivation for one input; for the other a derivation
    // that agrees with its desired state while the material read does not.
    const settleAt = async (
      leases: readonly CorpusProjectionIntentLease[],
      testNow: Date,
    ) =>
      await settleRejectedCorpusProjectionMaterials({
        runInTransaction,
        rejected: (
          await runInTransaction(
            async (tx) =>
              await readReservedCorpusProjectionMaterialsTx(tx, { leases }),
          )
        ).rejected,
        policy: POLICY,
        testNow,
        rederive: async (run, mismatched) =>
          await rederiveMismatchedCorpusProjectionDesiredStates(
            run,
            mismatched.filter(({ entityId }) => entityId !== gone),
          ),
      });
    const start = await now(model);
    const first = await reserveAt(start);
    expect(first.map(({ entityId }) => entityId).toSorted()).toEqual(
      [moved, gone].toSorted(),
    );
    // Both inputs moved without their desired states: both reservations now
    // name content no canonical row derives.
    await setCanonicalContent([moved, gone], "e");
    expect(await settleAt(first, start)).toMatchObject({
      cancelled: 1,
      retryScheduled: 1,
      blocked: 0,
      mismatchHeld: 1,
    });

    // The next turn, before the held retry is due, takes only the re-derived
    // input, at its new content, and that material is ready.
    const next = await now(model);
    expect(next.getTime()).toBeLessThan(start.getTime() + POLICY.retryDelayMs);
    const second = await reserveAt(next);
    expect(second.map(({ entityId }) => entityId)).toEqual([moved]);
    const firstMoved =
      first.find(({ entityId }) => entityId === moved) ??
      panic("Expected the moved input's first lease");
    expect(second.at(0)?.epoch).toBe(firstMoved.epoch + 1n);
    expect(second.at(0)?.fingerprint).not.toBe(firstMoved.fingerprint);
    const secondMaterials = await runInTransaction(
      async (tx) =>
        await readReservedCorpusProjectionMaterialsTx(tx, { leases: second }),
    );
    expect(secondMaterials.ready.map(({ lease }) => lease.entityId)).toEqual([
      moved,
    ]);
    expect(await reserveAt(start)).toEqual([]);
    expect(
      await reserveAt(new Date(start.getTime() + POLICY.retryDelayMs - 1)),
    ).toEqual([]);

    // Each due retry reads it once more, under the payload retry limit, and
    // the limit blocks it: no later turn reserves it again. Each wait doubles
    // the last one.
    let retryAt = start;
    for (let attempt = 2; attempt <= POLICY.payloadRetryLimit; attempt += 1) {
      retryAt = new Date(
        retryAt.getTime() + POLICY.retryDelayMs * 2 ** (attempt - 2),
      );
      // db-await-in-loop: each retry is due only after the previous one settled
      const retried = await reserveAt(retryAt);
      expect(retried.map(({ entityId }) => entityId)).toEqual([gone]);
      // db-await-in-loop: settles the retry this turn just reserved
      await settleAt(retried, retryAt);
    }
    const [blocked] = await readDesired([gone]);
    expect(blocked).toMatchObject({
      workStatus: "blocked",
      failureAttempts: POLICY.payloadRetryLimit,
      lastFailureKind: "canonical_input_mismatch",
    });
    expect(await reserveAt(new Date(retryAt.getTime() + 60 * 60_000))).toEqual(
      [],
    );

    // A desired-state change resets the block, and the restored input reads.
    await setCanonicalContent([gone], "d");
    await changeDesired(gone);
    const unblocked = await reserveAt(await now(model));
    expect(unblocked.map(({ entityId }) => entityId)).toEqual([gone]);
    expect(
      (
        await runInTransaction(
          async (tx) =>
            await readReservedCorpusProjectionMaterialsTx(tx, {
              leases: unblocked,
            }),
        )
      ).ready.map(({ lease }) => lease.entityId),
    ).toEqual([gone]);
  });

  test("re-derives current-state mismatches and projects them in the same build", async () => {
    const model = await newModel(SHARD_REVISIONS * 4);
    const mismatched = model.entityIds.filter(
      (_id, index) => index < SHARD_REVISIONS || index >= SHARD_REVISIONS * 2,
    );
    await db
      .update(legislationDocuments)
      .set({ contentHash: "e".repeat(64) })
      .where(
        inArray(
          legislationDocuments.id,
          mismatched.map((id) => toSafeId<"legislationDocument">(id)),
        ),
      );
    const outcome = await runBuild(model, QUIET_RUN);
    expect(outcome?.status).toBe("drained");
    expect(outcome?.progress).toMatchObject({
      proved: model.entityIds.length,
      canonicalInputMismatch: {
        revisions: mismatched.length,
        consecutivePages: 0,
      },
      notStarted: {
        cancelled: mismatched.length,
        leaseLost: 0,
        retryScheduled: 0,
        blocked: 0,
      },
    });
    const states = await readDesired(model.entityIds);
    expect(
      (await readStates(model.entityIds)).every(
        ({ appliedRevision }) => appliedRevision !== null,
      ),
    ).toBe(true);
    expect(
      states
        .filter(({ entityId }) => mismatched.includes(entityId))
        .every(({ desiredEpoch }) => desiredEpoch === 2n),
    ).toBe(true);
  });

  test("an all-mismatch stretch widens its pages and reports progress before any shard", async () => {
    const shardRevisions = 64;
    const pages = [
      CORPUS_PROJECTION_OFFLINE_FIRST_PAGE_REVISIONS,
      CORPUS_PROJECTION_OFFLINE_FIRST_PAGE_REVISIONS * 2,
      CORPUS_PROJECTION_OFFLINE_FIRST_PAGE_REVISIONS * 4,
      shardRevisions,
    ];
    const model = await newModel(pages.reduce((sum, page) => sum + page, 0));
    await setCanonicalContent(model.entityIds, "e");
    const reserveUnits: number[] = [];
    const progressReports: CorpusProjectionOfflineBuildProgress[] = [];
    const outcome = await runBuild(model, {
      ...QUIET_RUN,
      maxShardRevisions: shardRevisions,
      reserveUnits,
      progressReports,
      // Each page's re-derivation takes a report interval of the run's clock.
      rederive: async (run, leases) => {
        model.offsetMs += CORPUS_PROJECTION_OFFLINE_PROGRESS_REPORT_MS;
        return await rederiveMismatchedCorpusProjectionDesiredStates(
          run,
          leases,
        );
      },
    });
    expect(outcome?.status).toBe("drained");
    // Every lease of the first pages was re-derived, nothing built: each
    // page is as large as the first page plus every lease re-derived before.
    expect(reserveUnits.slice(0, pages.length)).toEqual(pages);
    expect(outcome?.progress.canonicalInputMismatch).toMatchObject({
      revisions: model.entityIds.length,
      rederived: model.entityIds.length,
      consecutivePages: 0,
    });
    expect(outcome?.progress.proved).toBe(model.entityIds.length);
    // The stretch reported its re-derived leases before any shard delivered.
    // The run's start opens the interval, so the first page closes it too.
    expect(
      progressReports
        .filter(({ shards }) => shards.delivered === 0)
        .slice(0, pages.length)
        .map(({ canonicalInputMismatch }) => canonicalInputMismatch.rederived),
    ).toEqual([8, 24, 56, 120]);
  });

  test("every shard reports once where its wall time went", async () => {
    const model = await newModel();
    const progressReports: CorpusProjectionOfflineBuildProgress[] = [];
    const outcome = await runBuild(model, { ...QUIET_RUN, progressReports });
    expect(outcome?.status).toBe("drained");
    expect(outcome?.progress.shards.timing).toBeNull();
    const timings = progressReports.flatMap(({ shards }) =>
      shards.timing === null ? [] : [shards.timing],
    );
    expect(
      timings.map(({ shard, slot, revisions, bytes }) => ({
        name: shard,
        slot,
        revisionCount: revisions,
        bytes,
      })),
    ).toEqual(
      model.shards.map(({ name, slot, revisionCount, bytes }) => ({
        name,
        slot,
        revisionCount,
        bytes,
      })),
    );
    expect(timings).toHaveLength(ENTITIES / SHARD_REVISIONS);

    /** How many of a wait a phase held, whatever cheaper ones it held too. */
    const held = (phaseMs: number, wait: keyof typeof PHASE_COST_MS) =>
      Math.floor(phaseMs / PHASE_COST_MS[wait]);
    for (const [index, { phaseMs, wallMs }] of timings.entries()) {
      // The clock here counts whole milliseconds, so nothing is rounded.
      expect(Object.values(phaseMs).reduce((sum, ms) => sum + ms, 0)).toBe(
        wallMs,
      );
      for (const phase of CORPUS_PROJECTION_SHARD_PHASES) {
        expect(phaseMs[phase]).toBeGreaterThanOrEqual(0);
      }
      // Nothing that waits is left without a phase of its own.
      expect(phaseMs.other).toBeLessThan(PHASE_COST_MS.transaction);
      expect({
        ...phaseMs,
        slotWait: held(phaseMs.slotWait, "delivery"),
        admission: held(phaseMs.admission, "admission"),
        read: held(phaseMs.read, "payload"),
        deliver: held(phaseMs.deliver, "delivery"),
      }).toMatchObject({
        // One slot: every shard but the first waits out the one before it.
        slotWait: index === 0 ? 0 : 1,
        admission: 3,
        read: SHARD_REVISIONS,
        deliver: 1,
      });
      // `settle` keeps the admissions of the proofs it waits for.
      expect(held(phaseMs.settle, "transaction")).toBeGreaterThan(0);
      for (const phase of ["reserve", "start", "record"] as const) {
        expect(held(phaseMs[phase], "transaction")).toBeGreaterThan(0);
        expect(held(phaseMs[phase], "admission")).toBe(0);
      }
      // Nothing else reads the clock during a build, so each takes one tick.
      expect(phaseMs.build).toBe(SHARD_REVISIONS);
      expect(phaseMs.write).toBeGreaterThan(0);
      expect(phaseMs.write).toBeLessThan(PHASE_COST_MS.transaction);
    }
  });

  test("bounds consecutive pages of mismatches re-deriving cannot move and resumes them once due", async () => {
    const heldCount =
      CORPUS_PROJECTION_OFFLINE_CANONICAL_MISMATCH_PAGE_LIMIT * SHARD_REVISIONS;
    const model = await newModel(heldCount + SHARD_REVISIONS * 2);
    const held = model.entityIds.slice(
      SHARD_REVISIONS,
      SHARD_REVISIONS + heldCount,
    );
    await setCanonicalContent(held, "e");
    const heldRun = {
      ...QUIET_RUN,
      rederive: KEEP_DESIRED,
      retryDelayMs: LONG_RETRY_MS,
    } satisfies RunCommand;
    const stopped = await runBuild(model, heldRun);
    expect(stopped?.status).toBe("canonical_input_mismatch");
    expect(stopped?.progress).toMatchObject({
      reserved: heldCount + SHARD_REVISIONS,
      started: SHARD_REVISIONS,
      proved: SHARD_REVISIONS,
      canonicalInputMismatch: {
        revisions: heldCount,
        pages: CORPUS_PROJECTION_OFFLINE_CANONICAL_MISMATCH_PAGE_LIMIT,
        consecutivePages:
          CORPUS_PROJECTION_OFFLINE_CANONICAL_MISMATCH_PAGE_LIMIT,
      },
      notStarted: { cancelled: 0, leaseLost: 0, retryScheduled: heldCount },
      outstanding: 0,
    });
    expect(stopped?.progress.cursor?.entityId).toBe(
      model.entityIds.at(SHARD_REVISIONS - 1),
    );
    expect(model.deliveries).toHaveLength(1);
    expect(
      (await readIntents(model.entityIds)).every(
        ({ status, leaseToken }) =>
          (status === "cancelled" || status === "applied") &&
          leaseToken === null,
      ),
    ).toBe(true);
    expect(
      (await readDesired(held)).every(
        ({ workStatus, lastFailureKind }) =>
          workStatus === "retry_scheduled" &&
          lastFailureKind === "canonical_input_mismatch",
      ),
    ).toBe(true);

    // A run before the retry is due does not take the held states again,
    // only the healthy tail the stopped run never reached.
    const early = await runBuild(model, heldRun, stopped?.progress.cursor);
    expect(early?.progress.reserved).toBe(SHARD_REVISIONS);
    expect(early?.progress.canonicalInputMismatch.revisions).toBe(0);
    const heldIntents = await readIntents(held);
    expect(heldIntents).toHaveLength(heldCount);
    expect(heldIntents.every(({ status }) => status === "cancelled")).toBe(
      true,
    );

    await setCanonicalContent(held, "d");
    model.offsetMs += LONG_RETRY_MS * 2;
    const resumed = await runBuild(model, QUIET_RUN, stopped?.progress.cursor);
    expect(resumed?.status).toBe("drained");
    expect(resumed?.progress.proved).toBe(heldCount);
    expect(
      (await readStates(model.entityIds)).every(
        ({ appliedRevision }) => appliedRevision !== null,
      ),
    ).toBe(true);
  });

  test("healthy pages reset the streak of held mismatches", async () => {
    const groups = CORPUS_PROJECTION_OFFLINE_CANONICAL_MISMATCH_PAGE_LIMIT + 1;
    const model = await newModel(groups * SHARD_REVISIONS * 2);
    const held = model.entityIds.filter(
      (_id, index) => index % (SHARD_REVISIONS * 2) < SHARD_REVISIONS,
    );
    await setCanonicalContent(held, "e");
    const outcome = await runBuild(model, {
      ...QUIET_RUN,
      rederive: KEEP_DESIRED,
      retryDelayMs: LONG_RETRY_MS,
    });
    expect(outcome?.status).not.toBe("canonical_input_mismatch");
    expect(outcome?.progress).toMatchObject({
      proved: model.entityIds.length - held.length,
      canonicalInputMismatch: { revisions: held.length, pages: groups },
      notStarted: { leaseLost: 0, retryScheduled: held.length },
    });
    expect(
      outcome?.progress.canonicalInputMismatch.consecutivePages,
    ).toBeLessThan(CORPUS_PROJECTION_OFFLINE_CANONICAL_MISMATCH_PAGE_LIMIT);
    await setCanonicalContent(held, "d");
    model.offsetMs += LONG_RETRY_MS * 2;
    const resumed = await runBuild(model, QUIET_RUN);
    expect(resumed?.status).toBe("drained");
    expect(resumed?.progress.proved).toBe(held.length);
  });

  test(
    "an offline route build converges under a crash at any step with no cleanup",
    async () => {
      const reached = tally();
      await assertProperty(
        "an offline route build converges under a crash at any step with no cleanup",
        fc.asyncProperty(
          fc.array(
            fc.oneof(
              { weight: 3, arbitrary: runCommand(crashDelivery, false) },
              { weight: 1, arbitrary: advance },
            ),
            { minLength: 1, maxLength: 5 },
          ),
          async (commands) => {
            const model = await newModel();
            await runCommands(model, commands);
            await drain(model);
            reached.add(model);
            const intents = await readIntents(model.entityIds);
            const states = await readStates(model.entityIds);
            // Crashes, kills and refusals alone never cost a delete: every
            // started revision is applied or withdrawn.
            for (const status of model.reached) {
              expect(CLEANUP_STATUSES.has(status)).toBe(false);
            }
            for (const intent of intents) {
              expect(["applied", "withdrawn", "cancelled"]).toContain(
                intent.status,
              );
            }
            // An empty delivery keeps its entities batched, in smaller
            // requests, so later runs serve every entity, except one whose
            // lone revision kept being killed: that is charged like any
            // isolated document fault, and blocked at the attempt limit.
            for (const state of states) {
              expect(state.appendRequestCap).toBe(512);
              if (state.workStatus === "blocked") {
                continue;
              }
              const served = intents.find(
                ({ id }) => id === state.appliedRevision,
              );
              expect(served?.status).toBe("applied");
            }
          },
        ),
        { numRuns: 40 },
      );
      expect(reached.of("withdrawn")).toBeGreaterThan(0);
      expect(reached.of("applied")).toBeGreaterThan(0);
      expect(reached.of("append_committed")).toBeGreaterThan(0);
    },
    propertyTestTimeout(600_000),
  );

  test(
    "every revision an offline route build started ends decided, and none it gave up holds a document",
    async () => {
      const reached = tally();
      await assertProperty(
        "every revision an offline route build started ends decided, and none it gave up holds a document",
        fc.asyncProperty(
          fc.array(
            fc.oneof(
              { weight: 3, arbitrary: runCommand(anyDelivery, true) },
              { weight: 1, arbitrary: advance },
            ),
            { minLength: 1, maxLength: 5 },
          ),
          async (commands) => {
            const model = await newModel();
            await runCommands(model, commands);
            await drain(model);
            reached.add(model);
            for (const intent of await readIntents(model.entityIds)) {
              const published = model.published.get(intent.id) ?? 0;
              expect([
                "applied",
                "withdrawn",
                "cancelled",
                "cleanup_pending",
              ]).toContain(intent.status);
              if (published > 0) {
                expect(["applied", "cleanup_pending"]).toContain(intent.status);
              }
            }
          },
        ),
        { numRuns: 40 },
      );
      expect(reached.of("withdrawn")).toBeGreaterThan(0);
      expect(reached.of("cleanup_pending")).toBeGreaterThan(0);
    },
    propertyTestTimeout(600_000),
  );

  test(
    "one offline route build accounts for every revision it reserved",
    async () => {
      await assertProperty(
        "one offline route build accounts for every revision it reserved",
        fc.asyncProperty(
          fc.array(survivedDelivery, { maxLength: 4 }),
          fc.constantFrom(1 as const, 2 as const),
          async (deliveries, slots) => {
            const model = await newModel();
            const outcome = await runBuild(model, {
              ...QUIET_RUN,
              deliveries,
              slots,
            });
            await assertStepInvariants(model);
            const { progress, status: ended } =
              outcome ?? panic("A run without crashes did not finish");
            // A refusal is an infrastructure failure, and a kill of a shard
            // this small leaves no smaller cap: both stop the run, typed.
            expect([
              "drained",
              "infrastructure_failed",
              "rate_too_slow",
            ]).toContain(ended);
            if (deliveries.every((delivery) => delivery === "ingest")) {
              expect(ended).toBe("drained");
            }
            const states = await readStates(model.entityIds);
            const intents = await readIntents(model.entityIds);
            const { notStarted } = progress;
            expect(progress.reserved).toBe(
              progress.started +
                notStarted.cancelled +
                notStarted.leaseLost +
                notStarted.retryScheduled +
                notStarted.blocked +
                notStarted.handedBack,
            );
            expect(progress.recorded).toBe(progress.started);
            expect(progress.recorded).toBe(
              progress.proved +
                progress.withdrawn +
                progress.sentToCleanup +
                progress.blockedByProof +
                progress.superseded +
                progress.awaitingProof,
            );
            expect(progress.awaitingProof).toBe(0);
            expect(progress.shards.delivered).toBe(model.shards.length);
            expect(progress.proved).toBe(
              intents.filter(({ status }) => status === "applied").length,
            );
            // Every entity the run handed back is in single requests now.
            expect(progress.perRowHandoffs).toBe(
              states.filter(({ appendRequestCap }) => appendRequestCap < 512)
                .length,
            );
            if (deliveries.every((delivery) => delivery === "ingest")) {
              expect(progress.proved).toBe(ENTITIES);
              expect(progress.perRowHandoffs).toBe(0);
            }
            // Every shard name is fresh, and every file is gone.
            expect(new Set(model.shards.map(({ name }) => name)).size).toBe(
              model.shards.length,
            );
          },
        ),
        { numRuns: 32 },
      );
    },
    propertyTestTimeout(600_000),
  );

  test("a refused shard of many entities leaves them batched and uncharged, and the next run delivers them all together", async () => {
    const model = await newModel();
    const first = await runBuild(model, {
      ...QUIET_RUN,
      deliveries: ["refuse"],
      maxShardRevisions: 8,
    });
    expect(model.deliveries).toEqual([
      { revisions: ENTITIES, poisoned: false },
    ]);
    expect(first?.progress.withdrawn).toBe(ENTITIES);
    expect(first?.progress.perRowHandoffs).toBe(0);
    // Nobody is charged for an empty run of many: every entity stays
    // batched, uncharged, and retries shortly.
    for (const state of await readStates(model.entityIds)) {
      expect(state).toMatchObject({
        appendRequestCap: 512,
        workStatus: "retry_scheduled",
        failureAttempts: 0,
      });
    }
    // A refusal says nothing about the documents: no request halves.
    for (const intent of await readIntents(model.entityIds)) {
      expect(intent.appendFault).toBe("none");
    }
    model.offsetMs += 60_000;
    const second = await runBuild(model, {
      ...QUIET_RUN,
      maxShardRevisions: 8,
    });
    expect(model.deliveries.slice(1)).toEqual([
      { revisions: ENTITIES, poisoned: false },
    ]);
    expect(second?.progress.proved).toBe(ENTITIES);
  });

  test("a revision that keeps its run from publishing is blocked within floor(log2 N) + 5 deliveries while its shard mates apply", async () => {
    const model = await newModel();
    const poison = model.entityIds.at(2) ?? panic("No entity");
    model.poisoned.add(poison);
    for (let round = 0; round < 16; round += 1) {
      // Past the retry each charged attempt schedules.
      model.offsetMs += 10 * 60_000;
      await runBuild(model, { ...QUIET_RUN, maxShardRevisions: 8 });
      await assertStepInvariants(model);
      const states = await readStates(model.entityIds);
      if (
        states.find(({ entityId }) => entityId === poison)?.workStatus ===
        "blocked"
      ) {
        break;
      }
    }
    const states = await readStates(model.entityIds);
    for (const state of states) {
      if (state.entityId === poison) {
        expect(state.workStatus).toBe("blocked");
      } else {
        expect(state.appliedRevision).not.toBeNull();
      }
    }
    const withPoison = model.deliveries.filter(({ poisoned }) => poisoned);
    // Halved from a request of N until alone, then charged to the limit.
    expect(withPoison.length).toBeLessThanOrEqual(
      Math.floor(Math.log2(ENTITIES)) + 5,
    );
    expect(withPoison.map(({ revisions }) => revisions)).toEqual([
      ENTITIES,
      ENTITIES / 2,
      1,
      1,
      1,
      1,
      1,
    ]);
  });

  test("revisions capped to one are each delivered alone, and uncapped ones never join them", async () => {
    const model = await newModel();
    // Shards of three that published nothing: each of their revisions may
    // next start only in a request of one.
    await runBuild(model, {
      ...QUIET_RUN,
      deliveries: ["empty", "empty"],
      maxShardRevisions: 3,
    });
    expect(model.deliveries.map(({ revisions }) => revisions)).toEqual([
      3, 3, 1, 1, 1, 1, 1, 1,
    ]);
    const later = await seedEntities(4);
    model.entityIds.push(...later);
    model.offsetMs += 60_000;
    const run = await runBuild(model, { ...QUIET_RUN, maxShardRevisions: 8 });
    // The four that never failed share one file, never joined by a capped one.
    expect(model.deliveries.slice(8).map(({ revisions }) => revisions)).toEqual(
      [4],
    );
    expect(run?.progress.proved).toBe(4);
    for (const state of await readStates(model.entityIds)) {
      expect(state).toMatchObject({ failureAttempts: 0 });
      expect(state.appliedRevision).not.toBeNull();
    }
  });

  test("a process death between the start transactions of one request converges, and nothing it started is delivered", async () => {
    const entities = 600;
    const model = await newModel(entities);
    // The request plans all 600 revisions: 512 start, then the process dies
    // before the second transaction.
    expect(
      await runBuild(model, {
        ...QUIET_RUN,
        maxShardRevisions: 8192,
        dieBeforeStartTransaction: 1,
      }),
    ).toBeNull();
    expect(model.deliveries).toEqual([]);
    const crashed = (await readIntents(model.entityIds)).filter(
      ({ status }) => status === "append_started",
    );
    expect(crashed.length).toBe(512);
    for (let round = 0; round < 4; round += 1) {
      model.offsetMs += PLAN.leaseMs + PLAN.endedAfterMs + 60_000;
      await runBuild(model, { ...QUIET_RUN, maxShardRevisions: 8192 });
      await assertStepInvariants(model);
    }
    const intents = await readIntents(model.entityIds);
    // Nothing of the crashed request reached the engine: its revisions are
    // withdrawn by the sweep's `none`, so nobody is charged and no request
    // halves; the entities are delivered later in requests as large as any.
    for (const { id } of crashed) {
      const intent = intents.find((candidate) => candidate.id === id);
      expect(intent?.status).toBe("withdrawn");
      expect(intent?.appendFault).toBe("none");
    }
    for (const state of await readStates(model.entityIds)) {
      expect(state.appliedRevision).not.toBeNull();
      expect(state.appendRequestCap).toBe(512);
      expect(state.failureAttempts).toBe(0);
    }
    expect(
      Math.max(...model.deliveries.map(({ revisions }) => revisions)),
    ).toBeGreaterThan(256);
  });

  test("a request handed back mid-run by a closed start window is delivered by the same run, which walks again from the head", async () => {
    const entities = 600;
    const model = await newModel(entities);
    // The request plans all 600: 512 start, then its second start
    // transaction runs past the start window and starts nothing.
    const run = await runBuild(model, {
      ...QUIET_RUN,
      maxShardRevisions: 8192,
      holdStartTransaction: {
        index: 1,
        ms: CORPUS_PROJECTION_OFFLINE_START_WINDOW_MS + 1000,
      },
    });
    const { progress, status } = run ?? panic("The run did not finish");
    expect(status).toBe("drained");
    // The 88 handed back sit behind the first pass's cursor; the second
    // pass, from the head, reserves and delivers exactly them.
    expect(model.deliveries.map(({ revisions }) => revisions)).toEqual([
      512,
      entities - 512,
    ]);
    expect(progress.notStarted.handedBack).toBe(entities - 512);
    expect(progress.walk.passes).toBeGreaterThanOrEqual(2);
    expect(progress.reserved).toBe(
      progress.started +
        progress.notStarted.cancelled +
        progress.notStarted.leaseLost +
        progress.notStarted.retryScheduled +
        progress.notStarted.blocked +
        progress.notStarted.handedBack,
    );
    expect(progress.started).toBe(entities);
    expect(progress.proved).toBe(entities);
    for (const state of await readStates(model.entityIds)) {
      expect(state.appliedRevision).not.toBeNull();
    }
  });

  test("a start admission covers the whole request, so a governor that waits never splits it across the start window", async () => {
    const entities = 600;
    const model = await newModel(entities);
    const starts: number[] = [];
    const run = await runBuild(model, {
      ...QUIET_RUN,
      maxShardRevisions: 8192,
      // As long as a lease allows between a shard's close and its start.
      holdStartAdmissionMs: POLICY.closeAllowanceMs - 1000,
      startUnits: starts,
    });
    // One admission per request, of the whole request, and the request then
    // started in full, in one file.
    expect(starts).toEqual([entities]);
    expect(model.deliveries.map(({ revisions }) => revisions)).toEqual([
      entities,
    ]);
    expect(run?.progress.notStarted.handedBack).toBe(0);
    expect(run?.progress.proved).toBe(entities);
  });

  // timeout: up to 24 whole offline build runs over 600 entities, each building, delivering and proving against PGlite.
  test("a revision that keeps a request of more than one transaction from publishing is blocked within floor(log2 N) + 5 deliveries", async () => {
    const entities = 600;
    const model = await newModel(entities);
    const poison = model.entityIds.at(2) ?? panic("No entity");
    model.poisoned.add(poison);
    for (let round = 0; round < 24; round += 1) {
      model.offsetMs += 10 * 60_000;
      await runBuild(model, { ...QUIET_RUN, maxShardRevisions: 8192 });
      const states = await readStates([poison]);
      if (states.at(0)?.workStatus === "blocked") {
        break;
      }
    }
    await assertStepInvariants(model);
    for (const state of await readStates(model.entityIds)) {
      if (state.entityId === poison) {
        expect(state.workStatus).toBe("blocked");
      } else {
        expect(state.appliedRevision).not.toBeNull();
      }
    }
    const withPoison = model.deliveries.filter(({ poisoned }) => poisoned);
    expect(withPoison.at(0)?.revisions).toBe(entities);
    expect(withPoison.length).toBeLessThanOrEqual(
      Math.floor(Math.log2(entities)) + 5,
    );
    // Each delivery with it held at most half the one before, until alone.
    for (const [index, delivery] of withPoison.entries()) {
      const before = withPoison.at(index - 1);
      if (index > 0 && before !== undefined && before.revisions > 1) {
        expect(delivery.revisions).toBeLessThanOrEqual(
          Math.floor(before.revisions / 2),
        );
      }
    }
  }, 600_000);

  test("an entity isolated into single requests is left to the per-row path", async () => {
    const model = await newModel();
    const isolated = model.entityIds.at(1) ?? panic("No entity");
    // What a retirement from a shared request leaves behind.
    await db.execute(
      sql`UPDATE ${corpusIndexProjectionStates}
        SET append_request_cap = 1
        WHERE entity_id = ${isolated}`,
    );
    const run = await runBuild(model, { ...QUIET_RUN, maxShardRevisions: 8 });
    expect(run?.progress.reserved).toBe(ENTITIES - 1);
    expect(run?.progress.proved).toBe(ENTITIES - 1);
    const intents = await readIntents([isolated]);
    expect(intents).toEqual([]);
  });

  test("an entity switched to single delivery after its reservation is started and delivered alone", async () => {
    const model = await newModel();
    model.switchToSingleAfterReserve = true;
    const run = await runBuild(model, { ...QUIET_RUN, maxShardRevisions: 8 });
    const single = model.switchedToSingle ?? panic("No entity was switched");
    expect(run?.progress.proved).toBe(ENTITIES);
    // The rest together, built from the same page; the single one after, in
    // a file of its own.
    expect(model.deliveries.map(({ revisions }) => revisions)).toEqual([
      ENTITIES - 1,
      1,
    ]);
    const [intent] = await db
      .select({ requestId: corpusIndexProjectionIntents.appendRequestId })
      .from(corpusIndexProjectionIntents)
      .where(eq(corpusIndexProjectionIntents.entityId, single));
    const [request] = await db
      .select({ count: sql<number>`count(*)::integer` })
      .from(corpusIndexProjectionIntents)
      .where(
        eq(
          corpusIndexProjectionIntents.appendRequestId,
          intent?.requestId ?? panic("Started without a request"),
        ),
      );
    expect(request?.count).toBe(1);
  });

  test("an offline start runs only first in a fresh read committed transaction", async () => {
    /**
     * The guard's refusal after `prepare`, or null when it lets the start
     * run; in a bare transaction, or under the corpus schema lane as
     * production's boundary runs every transaction.
     */
    const guard = async (
      prepare: (tx: Transaction) => Promise<void>,
      boundary: "bare" | "schema_lane" = "bare",
    ) =>
      (
        await Result.tryPromise({
          try: async () => {
            const work = async (raw: DriverTransaction) => {
              const tx = testTransaction(raw);
              await prepare(tx);
              await requireFreshReadCommittedStartTx(tx);
            };
            await (boundary === "bare"
              ? db.transaction(work)
              : runUnderCorpusSchemaLane({ database: db, work }));
          },
          catch: (cause: unknown) =>
            cause instanceof Error ? cause.message : String(cause),
        })
      ).match({ ok: () => null, err: (message) => message });
    const laneKey = sql`hashtext(${CORPUS_SCHEMA_LANE.domain}), hashtext(${CORPUS_SCHEMA_LANE.lane})`;
    const model = await newModel(1);
    const entityId = model.entityIds.at(0) ?? panic("No entity");
    expect(await guard(async () => undefined)).toBeNull();
    // A read takes no lock that could close a cycle.
    expect(
      await guard(async (tx) => {
        await tx.execute(
          sql`SELECT entity_id FROM ${corpusIndexProjectionStates} WHERE entity_id = ${entityId}`,
        );
      }),
    ).toBeNull();
    expect(
      await guard(async (tx) => {
        await tx.execute(
          sql`SELECT entity_id FROM ${corpusIndexProjectionStates} WHERE entity_id = ${entityId} FOR UPDATE`,
        );
      }),
    ).toContain("holds no lock yet");
    expect(
      await guard(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(1, 2)`);
      }),
    ).toContain("holds no lock yet");
    expect(
      await guard(async (tx) => {
        await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
      }),
    ).toContain("read committed");

    // The corpus schema lane held shared, as every production transaction
    // holds it, is the one lock let through; anything beside it is not.
    expect(await guard(async () => undefined, "schema_lane")).toBeNull();
    expect(
      await guard(async (tx) => {
        await tx.execute(
          sql`SELECT entity_id FROM ${corpusIndexProjectionStates} WHERE entity_id = ${entityId} FOR UPDATE`,
        );
      }, "schema_lane"),
    ).toContain("holds no lock yet");
    expect(
      await guard(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(1, 2)`);
      }, "schema_lane"),
    ).toContain("holds no lock yet");
    expect(
      await guard(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(1, 2)`);
      }, "schema_lane"),
    ).toContain("holds no lock yet");
    // The lane exclusive is refused, alone or beside the shared hold.
    expect(
      await guard(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${laneKey})`);
      }),
    ).toContain("holds no lock yet");
    expect(
      await guard(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${laneKey})`);
      }, "schema_lane"),
    ).toContain("holds no lock yet");
    // Whole starts under the lane: every run of this file goes through
    // `transactionRunner`, which holds the lane as production does.
    const started = await newModel();
    const run = await runBuild(started, { ...QUIET_RUN, maxShardRevisions: 8 });
    expect(run?.progress.started).toBe(ENTITIES);

    // A caller whose transactions run in repeatable read starts nothing.
    const refused = await newModel();
    refused.repeatableRead = true;
    expect(
      await rejectionOf(
        runBuild(refused, { ...QUIET_RUN, maxShardRevisions: 8 }),
      ),
    ).toMatchObject({
      message: expect.stringContaining("must run in read committed"),
    });
    expect(refused.deliveries).toEqual([]);
    expect(
      (await readIntents(refused.entityIds)).filter(
        ({ status }) => status !== "reserved",
      ),
    ).toEqual([]);
  });

  test("a second run on the same route is refused while the first holds its lock", async () => {
    const model = await newModel();
    model.lockHeld = true;
    const outcome = await runBuild(model, QUIET_RUN);
    expect(outcome?.status).toBe("lock_held");
    // A run that never held the route has nothing to count.
    expect(outcome?.publishedSplits).toEqual({ read: "not_read" });
    expect(await readIntents(model.entityIds)).toEqual([]);
  });

  test("a route whose live index is not its contract's is refused, naming the difference, before anything is reserved", async () => {
    const refusals = [
      { status: "different", path: "$.indexing_settings.merge_policy" },
      { status: "missing" },
    ] as const;
    for (const refusal of refusals) {
      const model = await newModel();
      const asked: CorpusIndexConfig[] = [];
      const outcome = await runBuild(model, {
        ...QUIET_RUN,
        attest: async (config) => {
          asked.push(config);
          return Result.ok(refusal);
        },
      });
      expect(outcome).toMatchObject({
        status: "index_config_refused",
        configRefusal: expect.stringContaining(
          refusal.status === "different" ? refusal.path : refusal.status,
        ),
        publishedSplits: { read: "not_read" },
      });
      expect(asked).toEqual([
        corpusIndexConfigFromManifest(MANIFEST, await routeOf(model)),
      ]);
      expect(model.transactions).toBe(0);
      expect(model.deliveries).toEqual([]);
      expect(await readIntents(model.entityIds)).toEqual([]);

      // Nothing was held back: the corrected index builds in full.
      expect((await runBuild(model, QUIET_RUN))?.progress.proved).toBe(
        ENTITIES,
      );
    }
  });

  test("a route whose index configuration cannot be read ends as an infrastructure failure, and the next run builds it", async () => {
    const failures = [
      new CorpusIndexError({ message: "503 from the engine", status: 503 }),
      new CorpusIndexError({ message: "timed out", reach: "unreachable" }),
    ];
    for (const failure of failures) {
      const model = await newModel();
      const outcome = await runBuild(model, {
        ...QUIET_RUN,
        attest: async () => Result.err(failure),
      });
      expect(outcome).toMatchObject({
        status: "infrastructure_failed",
        publishedSplits: { read: "not_read" },
      });
      expect(outcome).not.toHaveProperty("configRefusal");
      expect(model.transactions).toBe(0);
      expect(model.deliveries).toEqual([]);
      expect(await readIntents(model.entityIds)).toEqual([]);

      expect((await runBuild(model, QUIET_RUN))?.progress.proved).toBe(
        ENTITIES,
      );
    }
  });

  test("a pass that reaches the end of the queue does not end the walk: work behind a resumed cursor is delivered by the same run", async () => {
    const model = await newModel();
    const first = await runBuild(model, QUIET_RUN);
    expect(first?.status).toBe("drained");
    expect(first?.progress.proved).toBe(ENTITIES);
    // The receipt names the route's published splits as the run left them.
    expect(first?.publishedSplits).toEqual({
      read: "counted",
      count: FAKE_PUBLISHED_SPLITS,
    });
    // One entity sorts after the cursor the run resumes from, one before it.
    const seeded = await seedEntities(2);
    const ahead = seeded.at(0) ?? panic("Expected two entities");
    const behind = seeded.at(1) ?? panic("Expected two entities");
    model.entityIds.push(ahead, behind);
    await db.execute(
      sql`UPDATE ${corpusIndexProjectionStates}
        SET updated_at = clock_timestamp() - interval '2 hours'
        WHERE entity_id = ${behind}`,
    );
    const [cursorRow] = (
      await db.execute<{ runnableAt: string }>(
        sql`SELECT (clock_timestamp() - interval '1 hour')::text AS "runnableAt"`,
      )
    ).rows;
    const cursor = {
      runnableAt: cursorRow?.runnableAt ?? panic("No cursor instant"),
      entityId: "00000000-0000-0000-0000-000000000000",
    };
    const resumed = await runBuild(model, QUIET_RUN, cursor);
    // The first pass, from the cursor, reads only `ahead` and its short page
    // ends that pass, not the walk: the next pass, from the head, takes
    // `behind`.
    expect(resumed?.status).toBe("drained");
    expect(resumed?.progress.reserved).toBe(2);
    expect(resumed?.progress.proved).toBe(2);
    expect(resumed?.progress.walk.passes).toBeGreaterThanOrEqual(2);
    for (const state of await readStates([ahead, behind])) {
      expect(state.appliedRevision).not.toBeNull();
    }
  });

  test("a delivery that fails outside its documents stops the run and charges nobody, however often the runner relaunches", async () => {
    const model = await newModel();
    // Every revision travels alone, where a document fault would be charged.
    for (let launch = 0; launch < 8; launch += 1) {
      model.offsetMs += 10 * 60_000;
      // db-await-in-loop: one whole run per relaunch, each after the last
      const outcome = await runBuild(model, {
        ...QUIET_RUN,
        deliveries: [launch % 2 === 0 ? "broken" : "refuse"],
        maxShardRevisions: 1,
      });
      expect(outcome?.status).toBe("infrastructure_failed");
      expect(outcome?.progress.shards.infrastructureFailures).toBe(1);
      expect(outcome?.progress.shards.delivered).toBe(1);
      await assertStepInvariants(model);
    }
    for (const state of await readStates(model.entityIds)) {
      expect(state.workStatus).not.toBe("blocked");
      expect(state.failureAttempts).toBe(0);
      expect(state.appendRequestCap).toBe(512);
    }
    // Once the engine is back, the next run delivers every entity.
    model.offsetMs += 10 * 60_000;
    const healed = await runBuild(model, {
      ...QUIET_RUN,
      maxShardRevisions: 8,
    });
    expect(healed?.status).toBe("drained");
    for (const state of await readStates(model.entityIds)) {
      expect(state.appliedRevision).not.toBeNull();
    }
  });

  test("a shard of several killed short is never charged, halves its revisions' requests, and a byte cap that cannot shrink further stops the run typed", async () => {
    const model = await newModel();
    const outcome = await runBuild(model, {
      ...QUIET_RUN,
      deliveries: ["kill_before_publish"],
      maxShardRevisions: 2,
    });
    // A shard this small killed means a rate below the slowest the plan
    // accepts: half of it cannot hold the largest revision.
    expect(outcome?.status).toBe("rate_too_slow");
    expect(outcome?.progress.shards.killedTooLarge).toBe(1);
    expect(outcome?.progress.withdrawn).toBe(2);
    const killed = (await readIntents(model.entityIds)).filter(
      ({ status }) => status === "withdrawn",
    );
    expect(killed.map(({ appendFault }) => appendFault)).toEqual([
      "killed",
      "killed",
    ]);
    for (const state of await readStates(model.entityIds)) {
      expect(state.failureAttempts).toBe(0);
      expect(state.workStatus).not.toBe("blocked");
      expect(state.appendRequestCap).toBe(512);
    }
  });

  test("a revision killed alone again and again in one run is charged once, with its own recorded reason", async () => {
    const model = await newModel(1);
    const outcome = await runBuild(model, {
      ...QUIET_RUN,
      deliveries: Array.from(
        { length: 8 },
        () => "kill_before_publish" as const,
      ),
      maxShardRevisions: 1,
    });
    // The run that charged it does not take it again: one incident cannot
    // spend its attempts, and the run still drains.
    expect(outcome?.status).toBe("drained");
    expect(outcome?.progress.shards.killedAlone).toBe(1);
    expect(model.shards).toHaveLength(1);
    const [state] = await readStates(model.entityIds);
    expect(state?.failureAttempts).toBe(1);
    expect(state?.workStatus).toBe("retry_scheduled");
    const [message] = await db
      .select({ message: corpusIndexProjectionStates.lastFailureMessage })
      .from(corpusIndexProjectionStates)
      .where(
        eq(
          corpusIndexProjectionStates.entityId,
          model.entityIds.at(0) ?? panic("No entity"),
        ),
      );
    expect(message?.message).toBe(CORPUS_PROJECTION_OFFLINE_LONE_KILL_MESSAGE);
  });

  test("a first lone kill with a full budget and nothing measured is the revision's own fault: charged like a lone indexer failure, and blocked at the attempt limit", async () => {
    const model = await newModel(1);
    let killedAlone = 0;
    for (let launch = 0; launch < 8; launch += 1) {
      model.offsetMs += 10 * 60_000;
      // db-await-in-loop: one whole run per relaunch, each after the last
      const outcome = await runBuild(model, {
        ...QUIET_RUN,
        deliveries: Array.from(
          { length: 8 },
          () => "kill_before_publish" as const,
        ),
        maxShardRevisions: 1,
      });
      // No earlier shard measured a rate too slow for it, so each kill is
      // the revision's: charged, with no byte cap halved and no stop.
      expect(outcome?.status).toBe("drained");
      expect(outcome?.progress.shards.killedTooLarge).toBe(0);
      expect(outcome?.progress.shards.shardByteCap).toBe(PLAN.shardByteCap);
      killedAlone += outcome?.progress.shards.killedAlone ?? 0;
      if ((await readStates(model.entityIds)).at(0)?.workStatus === "blocked") {
        break;
      }
    }
    const [state] = await readStates(model.entityIds);
    expect(state?.workStatus).toBe("blocked");
    expect(state?.failureAttempts).toBe(
      CORPUS_PROJECTION_APPEND_UNKNOWN_ATTEMPT_LIMIT,
    );
    expect(killedAlone).toBe(CORPUS_PROJECTION_APPEND_UNKNOWN_ATTEMPT_LIMIT);
    for (const intent of await readIntents(model.entityIds)) {
      expect(intent.appendFault).toBe("documents");
    }
  });

  test("whatever prover decides them, revisions whose delivery said nothing about their documents are never charged", async () => {
    const refused = await newModel();
    // Alone, where a document fault would be charged; the run dies before
    // its own proof, so another actor decides them.
    expect(
      await runBuild(refused, {
        ...QUIET_RUN,
        deliveries: ["broken", "refuse"],
        maxShardRevisions: 1,
        dieBeforeProof: true,
      }),
    ).toBeNull();
    const decided = await proveAsAnotherActor(refused);
    expect(decided).toMatchObject({ status: "proved", withdrawn: 1 });
    const intents = await readIntents(refused.entityIds);
    expect(
      intents
        .filter(({ status }) => status === "withdrawn")
        .map(({ appendFault }) => appendFault),
    ).toEqual(["none"]);
    for (const state of await readStates(refused.entityIds)) {
      expect(state.failureAttempts).toBe(0);
      expect(state.appendRequestCap).toBe(512);
    }
  });

  test.each(["crash_before", "throw"] as const)(
    "a lone revision whose delivery ended in %s is committed by the sweep as uncharged, and another prover charges nothing",
    async (delivery) => {
      const model = await newModel();
      const run = runBuild(model, {
        ...QUIET_RUN,
        deliveries: [delivery],
        maxShardRevisions: 1,
      });
      if (delivery === "throw") {
        expect(await rejectionOf(run)).toMatchObject({
          message: expect.stringContaining("lost its connection"),
        });
        model.lockHeld = false;
      } else {
        expect(await run).toBeNull();
      }
      expect(
        (await readIntents(model.entityIds)).filter(
          ({ status }) => status === "append_started",
        ),
      ).toHaveLength(1);
      const decided = await proveAsAnotherActor(model);
      expect(decided).toMatchObject({ status: "proved", withdrawn: 1 });
      const withdrawn =
        (await readIntents(model.entityIds)).find(
          ({ status }) => status === "withdrawn",
        ) ?? panic("Nothing was withdrawn");
      expect(withdrawn.appendFault).toBe("none");
      for (const state of await readStates(model.entityIds)) {
        expect(state.failureAttempts).toBe(0);
        expect(state.workStatus).not.toBe("blocked");
      }
      // Nothing was halved: the entity's next request may be as large as any.
      // Read before the transaction: the model clock reads the database.
      const leaseExpiresAt = await now(model);
      const caps = await db.transaction(
        async (tx) =>
          await readCorpusProjectionOfflineRequestCapsTx(testTransaction(tx), [
            {
              intentId: withdrawn.id,
              family: TARGET.family,
              generation: TARGET.generation,
              entityId: withdrawn.entityId,
              epoch: withdrawn.epoch,
              fingerprint: withdrawn.fingerprint,
              indexId: withdrawn.indexId,
              leaseToken: Bun.randomUUIDv7(),
              leaseExpiresAt,
              appendRequestCap: 512,
            },
          ]),
      );
      expect([...caps.values()]).toEqual([
        CORPUS_INDEX_OFFLINE_REQUEST_MAX_REVISIONS,
      ]);
    },
  );

  test("a full-size shard that only capped revisions reach is closed after one page: the run holds at most one page of waiting blocks", async () => {
    const entities = 16;
    const model = await newModel(entities);
    // Two shards of eight fail on what they hold: each revision may next
    // start only in a request of four. The same run walks again and finds
    // only capped revisions while its next shard is a full one.
    const run = await runBuild(model, {
      ...QUIET_RUN,
      deliveries: ["empty", "empty"],
      maxShardRevisions: 8,
    });
    expect(model.deliveries.map(({ revisions }) => revisions)).toEqual([
      8, 8, 4, 4, 4, 4,
    ]);
    expect(run?.status).toBe("drained");
    // One page of the empty full-size shard, never the whole capped backlog.
    expect(run?.progress.waitingPeak).toBeGreaterThan(0);
    expect(run?.progress.waitingPeak).toBeLessThanOrEqual(8);
    for (const state of await readStates(model.entityIds)) {
      expect(state.appliedRevision).not.toBeNull();
    }
  });

  /** Another actor (the per-row path) starts one entity's revision. */
  const startPerRow = async (model: Model) => {
    const held = model.entityIds.at(0) ?? panic("No entity");
    const testNow = await now(model);
    await db.transaction(async (raw) => {
      const tx = testTransaction(raw);
      const leases = await reserveCorpusProjectionIntentsTx(tx, {
        ...TARGET,
        scope: {
          type: "subjects",
          entityIds: [toSafeId<"legislationDocument">(held)],
        },
        limit: 1,
        leaseMs: PLAN.leaseMs,
        testNow,
      });
      await startCorpusProjectionAppendBatchTx(tx, { leases, testNow });
    });
    return held;
  };

  test("a run waits out another actor's start on its route, then ends drained once the sweep settles it", async () => {
    const model = await newModel();
    const held = await startPerRow(model);
    const run = await runBuild(model, {
      ...QUIET_RUN,
      expireLeasesOnSleep: true,
    });
    // The per-row start is waited for until its lease ends, never taken
    // over: the sweep then sends its unknown outcome to cleanup, which the
    // per-row path owns, and nothing of the route is outstanding.
    expect(run?.status).toBe("drained");
    expect(run?.progress.outstanding).toBe(0);
    expect(run?.progress.proved).toBe(ENTITIES - 1);
    expect((await readIntents([held])).map(({ status }) => status)).toEqual([
      "cleanup_pending",
    ]);
  });

  test("a run that stops reserving before an outstanding start is decidable ends awaiting proof, and a later run settles the route", async () => {
    const model = await newModel();
    await startPerRow(model);
    // The run stops reserving well before the per-row lease ends.
    const short = await runBuild(model, {
      ...QUIET_RUN,
      expireLeasesOnSleep: true,
      deadlineInMs: PLAN.stopReservingBeforeMs + PLAN.leaseMs / 2,
    });
    expect(short?.status).toBe("awaiting_proof");
    expect(short?.progress.outstanding).toBe(1);
    expect(short?.progress.proved).toBe(ENTITIES - 1);
    // The caller runs the build again once the lease has ended.
    model.offsetMs += PLAN.leaseMs;
    const later = await runBuild(model, QUIET_RUN);
    expect(later?.status).toBe("drained");
    expect(later?.progress.outstanding).toBe(0);
  });

  test("a shard started while its generation was building is not delivered once it serves", async () => {
    const model = await newModel();
    const outcome = await runBuild(model, {
      ...QUIET_RUN,
      maxShardRevisions: 8,
      serveAfterStart: true,
    });
    await db
      .update(corpusIndexGenerations)
      .set({ status: "building" })
      .where(eq(corpusIndexGenerations.generation, TARGET.generation));
    expect(outcome?.status).toBe("generation_not_building");
    expect(model.deliveries).toEqual([]);
    for (const intent of await readIntents(model.entityIds)) {
      expect(intent.appendFault).toBe("none");
    }
    for (const state of await readStates(model.entityIds)) {
      expect(state.failureAttempts).toBe(0);
    }
  });

  test("a shard killed at its deadline whose census is exact is a merge that ran over, not a failure", async () => {
    const model = await newModel();
    const outcome = await runBuild(model, {
      ...QUIET_RUN,
      deliveries: ["kill_after_publish"],
      maxShardRevisions: 2,
    });
    expect(outcome?.status).toBe("drained");
    expect(outcome?.progress.shards.mergeOverruns).toBe(1);
    expect(outcome?.progress.shards.killedTooLarge).toBe(0);
    expect(outcome?.progress.shards.shardByteCap).toBe(PLAN.shardByteCap);
    expect(outcome?.progress.proved).toBe(ENTITIES);
  });

  test("a new holder delivers only after the indexers an earlier holder started have certainly ended", async () => {
    const model = await newModel();
    // The earlier process dies while its indexer may still run.
    expect(
      await runBuild(model, {
        ...QUIET_RUN,
        deliveries: ["crash_before"],
        maxShardRevisions: 2,
      }),
    ).toBeNull();
    const [latest] = await db
      .select({
        startedAt: sql<string>`max(${corpusIndexProjectionIntents.appendStartedAt})::text`,
      })
      .from(corpusIndexProjectionIntents)
      .where(inArray(corpusIndexProjectionIntents.entityId, model.entityIds));
    const endedAtMs =
      new Date(latest?.startedAt ?? panic("Nothing started")).getTime() +
      PLAN.endedAfterMs;
    const delivered = model.shards.length;
    const deliveredAt: number[] = [];
    const outcome = await runBuild(model, {
      ...QUIET_RUN,
      maxShardRevisions: 2,
      expireLeasesOnSleep: true,
      onDelivery: async () => {
        deliveredAt.push((await now(model)).getTime());
      },
    });
    // The dead holder's two starts keep their leases past their indexer's
    // end. The run waits for those leases, sweeps and proves them (withdrawn,
    // uncharged), and delivers their entities too: drained within one run.
    expect(outcome?.status).toBe("drained");
    expect(outcome?.progress.outstanding).toBe(0);
    expect(model.shards.length).toBeGreaterThan(delivered);
    expect(Math.min(...deliveredAt)).toBeGreaterThanOrEqual(endedAtMs);
    for (const state of await readStates(model.entityIds)) {
      expect(state.appliedRevision).not.toBeNull();
      expect(state.failureAttempts).toBe(0);
    }
  });

  test("a lone kill handed less than the indexing window charges nobody and stops the run", async () => {
    const model = await newModel(1);
    // The lock check right before the hand-off waits until less than the
    // indexing window is left of the kill budget.
    model.stillHeldDelaysMs = [
      0,
      PLAN.killBudgetMs - Math.floor(PLAN.indexingWindowMs / 2),
    ];
    const outcome = await runBuild(model, {
      ...QUIET_RUN,
      deliveries: ["kill_before_publish"],
      maxShardRevisions: 1,
    });
    const handed = model.shards.at(0) ?? panic("Nothing was delivered");
    expect(handed.killAfterMs).toBeGreaterThan(0);
    expect(handed.killAfterMs).toBeLessThan(PLAN.indexingWindowMs);
    expect(outcome?.status).toBe("infrastructure_failed");
    expect(outcome?.progress.shards.killedAlone).toBe(0);
    expect(
      (await readIntents(model.entityIds)).map(
        ({ appendFault }) => appendFault,
      ),
    ).toEqual(["none"]);
    for (const state of await readStates(model.entityIds)) {
      expect(state.failureAttempts).toBe(0);
    }
  });

  test("after fast failures, a lone kill handed less than a complete shard of its size needed is not the revision's", async () => {
    const model = await newModel(4);
    // Two shards fail at once on what they hold, one ingests only just
    // inside its budget, and the last is handed a minute less and killed.
    model.stillHeldDelaysMs = [0, 0, 0, 0, 0, 0, 0, 60_000];
    const outcome = await runBuild(model, {
      ...QUIET_RUN,
      deliveries: ["empty", "empty", "ingest_slow", "kill_before_publish"],
      maxShardRevisions: 1,
    });
    // The failures measure nothing; the slow shard of the same size needed
    // longer than the killed revision was handed: its budget was short.
    expect(outcome?.status).toBe("infrastructure_failed");
    expect(outcome?.progress.shards.killedAlone).toBe(0);
    expect(model.shards.map(({ revisionCount }) => revisionCount)).toEqual([
      1, 1, 1, 1,
    ]);
    const intents = await readIntents(model.entityIds);
    const killed = intents.filter(({ appendFault }) => appendFault === "none");
    expect(killed.map(({ status }) => status)).toEqual(["withdrawn"]);
    const state = (await readStates(model.entityIds)).find(
      ({ entityId }) => entityId === killed.at(0)?.entityId,
    );
    expect(state?.failureAttempts).toBe(0);
  });

  test("a large revision that hangs every run is blocked at the attempt limit, whatever smaller shards measured", async () => {
    const model = await newModel(4);
    const hanging = model.entityIds.at(0) ?? panic("No entity");
    model.hanging.add(hanging);
    model.large.add(hanging);
    let killedAlone = 0;
    for (let launch = 0; launch < 8; launch += 1) {
      model.offsetMs += 10 * 60_000;
      // db-await-in-loop: one whole run per relaunch, each after the last
      const outcome = await runBuild(model, {
        ...QUIET_RUN,
        // The small revisions ingest slowly: their rate, fixed costs and
        // all, says nothing about a revision this much larger.
        deliveries: Array.from({ length: 16 }, () => "ingest_slow" as const),
        maxShardRevisions: 1,
      });
      expect(outcome?.status).toBe("drained");
      killedAlone += outcome?.progress.shards.killedAlone ?? 0;
      const [state] = await readStates([hanging]);
      if (state?.workStatus === "blocked") {
        break;
      }
    }
    const [state] = await readStates([hanging]);
    expect(state?.workStatus).toBe("blocked");
    expect(killedAlone).toBe(CORPUS_PROJECTION_APPEND_UNKNOWN_ATTEMPT_LIMIT);
    for (const intent of await readIntents([hanging])) {
      expect(intent.appendFault).toBe("documents");
    }
    for (const other of await readStates(model.entityIds.slice(1))) {
      expect(other.appliedRevision).not.toBeNull();
    }
  });

  test("a run whose delivery rejects keeps the route until that delivery's indexer has certainly ended", async () => {
    const model = await newModel();
    const failure = await rejectionOf(
      runBuild(model, {
        ...QUIET_RUN,
        deliveries: ["throw"],
        maxShardRevisions: 2,
      }),
    );
    expect(failure).toMatchObject({
      message: expect.stringContaining("lost its connection"),
    });
    const shard = model.shards.at(0) ?? panic("Nothing was delivered");
    expect(model.lockHeld).toBe(false);
    expect(
      (model.lockReleasedAt ?? panic("The lock was never released")).getTime(),
    ).toBeGreaterThanOrEqual(
      shard.killDeadline.getTime() +
        CORPUS_PROJECTION_OFFLINE_INDEXER_END_MARGIN_MS,
    );
  });

  test("a reservation page re-checks that the generation is still building", async () => {
    const model = await newModel();
    const outcome = await runBuild(model, {
      ...QUIET_RUN,
      serveBeforeReservePage: 0,
    });
    await db
      .update(corpusIndexGenerations)
      .set({ status: "building" })
      .where(eq(corpusIndexGenerations.generation, TARGET.generation));
    expect(outcome?.status).toBe("generation_not_building");
    expect(outcome?.progress.reserved).toBe(0);
    expect(await readIntents(model.entityIds)).toEqual([]);
  });
});
