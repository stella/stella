/**
 * A case-law row that cannot become projection input is quarantined, not
 * fatal, on every path of the append cycle that derives from it: the
 * material read, the ranking-signal drain and settlement's re-derivation.
 * Each blocks that row's state as `canonical_invalid` with the derivation
 * revision and identifier cap that refused it, and lets the rows beside it
 * proceed; the next cycle passes it by. A derivation under another revision
 * or cap queues it again without an operator step, and so does a repair
 * that finds the row derives again. A failure of the reads themselves still
 * fails the cycle. Whatever its rows, a decision owed an erasure is erased.
 */
import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_IDENTIFIER_STORED_MAX_COUNT } from "@stll/legal-ast/decision-identifier";
import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawRankingSignalChanges,
  caseLawSearchDocuments,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexGroupEnrollments,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  corpusIndexRouteProofs,
  publishedCaseLawDecisions,
  systemAuditRuns,
} from "@/api/db/schema";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  type CaseLawRootHandle,
  readOnlyHandles,
} from "@/api/lib/case-law/maintenance-lane";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import {
  caseLawCorpusAppliedRevision,
  currentCaseLawCorpusProjection,
  servedCaseLawCorpusProjection,
} from "@/api/lib/legal-search/case-law-corpus-projection";
import { drainCaseLawRankingSignalChanges } from "@/api/lib/legal-search/case-law-ranking-signal-drain";
import { indexDecision } from "@/api/lib/legal-search/case-law-search-index";
import type { CorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import { enrolledCorpusIndexGroupContracts } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  attestCorpusIndexGroupEnrollmentTx,
  bindCorpusIndexGroupEnrollmentTx,
} from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { bootstrapCorpusProjectionDesiredStateBatchTx } from "@/api/lib/legal-search/corpus-index-projection-bootstrap";
import {
  CORPUS_PROJECTION_DERIVATION_REVISION,
  CURRENT_CORPUS_PROJECTION_DERIVATION,
  parseCorpusProjectionQuarantineMessage,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import {
  countBlockedCorpusProjectionStatesTx,
  countStalledCleanupCorpusProjectionTx,
} from "@/api/lib/legal-search/corpus-index-projection-census-store";
import {
  claimCorpusProjectionCleanupTx,
  recordCorpusProjectionDeleteTx,
  requeueStalledCorpusProjectionCleanups,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import {
  advanceCorpusProjectionDesiredStateTx,
  ensureCorpusProjectionDesiredStateTx,
  lockActiveCorpusProjectionSourceByIdTx,
  lockActiveCorpusProjectionSourceTx,
  reconcileCorpusProjectionDesiredStatesTx,
  synchronizeAfterStalledCleanupRequeueTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { corpusIndexAppendPublishDelayMs } from "@/api/lib/legal-search/corpus-index-projection-engine";
import { advanceCorpusProjectionErasuresTx } from "@/api/lib/legal-search/corpus-index-projection-erasure-store";
import { executeCorpusProjectionAppendCycle } from "@/api/lib/legal-search/corpus-index-projection-executor";
import { readCaseLawMaterialIdentifiersTx } from "@/api/lib/legal-search/corpus-index-projection-materials";
import { drainCorpusProjectionProofs } from "@/api/lib/legal-search/corpus-index-projection-prover";
import { createCorpusProjectionPublicationLog } from "@/api/lib/legal-search/corpus-index-projection-publication";
import {
  readQuarantinedCorpusProjectionStatesTx,
  requeueQuarantinedCorpusProjectionStates,
  synchronizeLockedCaseLawProjectionBatchTx,
} from "@/api/lib/legal-search/corpus-index-projection-quarantine";
import {
  classifyCorpusProjectionReservationFailures,
  settleRejectedCorpusProjectionMaterials,
} from "@/api/lib/legal-search/corpus-index-projection-revision-block";
import { CORPUS_PROJECTION_GENERATION_SCOPE } from "@/api/lib/legal-search/corpus-index-projection-scope";
import { quarantineCanonicalInvalidCorpusProjectionStatesTx } from "@/api/lib/legal-search/corpus-index-projection-state-work";
import {
  CORPUS_PROJECTION_LEASE_MAX_MS,
  reserveCorpusProjectionIntentsTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { projectCaseLawDecisionsTx } from "@/api/lib/legal-search/corpus-projectability-write";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import { logger } from "@/api/lib/observability/logger";
import {
  runCorpusGenerationCommand,
  type WithCorpusDatabase,
} from "@/api/scripts/corpus-generation";
import { committedIngest } from "@/api/tests/helpers/corpus-index-ingest-outcome";
import { unpacedCorpusProjectionAppendPacer } from "@/api/tests/helpers/corpus-projection-append-pacer";
import { travelCorpusProjectionClock } from "@/api/tests/helpers/corpus-projection-lifecycle-guard-off";
import { corpusProjectionMigrationDdl } from "@/api/tests/helpers/corpus-projection-migration-ddl";
import { caughtUpShardPositions } from "@/api/tests/helpers/corpus-projection-publication";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/** A generation whose projection carries the ranking signals. */
const GENERATION = "case_law_v10";
const MANIFEST = CORPUS_INDEX_MANIFESTS[GENERATION];
const TARGET = { family: "case_law", generation: GENERATION } as const;
const SOURCE_ID = toSafeId<"caseLawSource">(
  "0198e331-e578-7000-8000-000000000901",
);
const decisionId = (index: number): SafeId<"caseLawDecision"> =>
  toSafeId<"caseLawDecision">(
    `0198e331-e578-7000-8000-0000000009${String(index).padStart(2, "0")}`,
  );
const HEALTHY = [decisionId(1), decisionId(3)] as const;
const INVALID = decisionId(2);
const DECISIONS = [decisionId(1), INVALID, decisionId(3)] as const;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const runInTransaction = async <T>(work: (tx: Transaction) => Promise<T>) =>
  await db.transaction(async (tx) => await work(testTransaction(tx)));

/** Identifiers of `decision`, each its own case number. */
const identifiersOf = (decision: string, count: number) =>
  Array.from({ length: count }, (_, index) => {
    const value = `${String(index).padStart(4, "0")} Cdo 1/2020`;
    return {
      decisionId: toSafeId<"caseLawDecision">(decision),
      type: "case-number" as const,
      value,
      normalizedValue: value,
    };
  });

/**
 * The engine the cycles write to: the documents it holds, by the revision
 * that wrote them, each with its decision. A census counts them, and a
 * cleanup's delete takes a revision's documents away.
 */
const engineDocuments = new Map<string, { entityId: string; count: number }>();

const acceptDocuments = (ndjson: string): void => {
  for (const line of ndjson.split("\n")) {
    const { document_id, projection_revision } = JSON.parse(line);
    if (
      typeof document_id !== "string" ||
      typeof projection_revision !== "string"
    ) {
      panic("An accepted document names no decision or revision");
    }
    engineDocuments.set(projection_revision, {
      entityId: document_id,
      count: (engineDocuments.get(projection_revision)?.count ?? 0) + 1,
    });
  }
};

/** The decisions the engine holds any document of. */
const indexedEntityIds = (): string[] =>
  [
    ...new Set(
      Array.from(engineDocuments.values(), ({ entityId }) => entityId),
    ),
  ].toSorted();

const reset = async (): Promise<void> => {
  engineDocuments.clear();
  await db.delete(caseLawSearchDocuments).where(sql`true`);
  // States first: an applied state names its revision.
  await db.delete(corpusIndexProjectionStates).where(sql`true`);
  await db.delete(corpusIndexProjectionIntents).where(sql`true`);
  await db.delete(caseLawRankingSignalChanges).where(sql`true`);
  await db.delete(caseLawDecisionIdentifiers).where(sql`true`);
  await db.delete(caseLawDecisions).where(sql`true`);
  await db.delete(caseLawSources).where(sql`true`);
  await db.delete(corpusIndexRouteProofs).where(sql`true`);
  await db.delete(corpusIndexGroupEnrollments).where(sql`true`);
  await db.delete(corpusIndexGenerations).where(sql`true`);
  await db.delete(systemAuditRuns).where(sql`true`);

  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "projection-quarantine",
    name: "Projection quarantine",
  });
  await db.insert(caseLawDecisions).values(
    DECISIONS.map((id, index) => ({
      id,
      sourceId: SOURCE_ID,
      caseNumber: `21 Cdo ${String(index + 1)}/2020`,
      court: "Nejvyšší soud",
      country: "CZE",
      language: "cs",
      decisionDate: "2020-01-01",
      contentHash: String(index + 1).repeat(64),
      textS3Key: corpusKeys({
        documentId: id,
        jurisdiction: "CZE",
        contentHash: String(index + 1).repeat(64),
      }).textKey,
    })),
  );
  await db.insert(corpusIndexGenerations).values({
    ...TARGET,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(MANIFEST),
    status: "building",
  });
  // Each index under a contract of its own takes appends once attested.
  for (const {
    indexGroup,
    effectiveDigest,
  } of enrolledCorpusIndexGroupContracts(MANIFEST)) {
    // db-await-in-loop: the generation's few enrolled groups, one at a time
    await runInTransaction(async (tx) => {
      await bindCorpusIndexGroupEnrollmentTx(tx, {
        manifest: MANIFEST,
        indexGroup,
      });
      await attestCorpusIndexGroupEnrollmentTx(tx, {
        manifest: MANIFEST,
        indexGroup,
        effectiveDigest,
      });
    });
  }
  for (const entityId of DECISIONS) {
    // db-await-in-loop: three fixture rows, one desired state each
    await runInTransaction(
      async (tx) =>
        await ensureCorpusProjectionDesiredStateTx(
          tx,
          { family: "case_law", entityId },
          GENERATION,
        ),
    );
  }
  // Written after its desired state, as a writer past the cap would leave
  // it: the read finds more identifiers than a decision may store.
  await db
    .insert(caseLawDecisionIdentifiers)
    .values(identifiersOf(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT + 88));
  await db.delete(caseLawRankingSignalChanges).where(sql`true`);
};

/** One append cycle over the generation, or over `entityIds` alone. */
const runCycle = async (entityIds?: SafeId<"caseLawDecision">[]) =>
  await executeCorpusProjectionAppendCycle({
    runInTransaction,
    client: {
      ingestQueuedBatch: async ({ ndjson }) => {
        acceptDocuments(ndjson);
        return committedIngest();
      },
    },
    pacer: unpacedCorpusProjectionAppendPacer(),
    ...TARGET,
    scope:
      entityIds === undefined
        ? CORPUS_PROJECTION_GENERATION_SCOPE
        : { type: "subjects", entityIds },
    limit: 8,
    fillWindowMs: 60_000,
    payloadReadConcurrency: 2,
    retryDelayMs: 5000,
    payloadRetryLimit: 3,
    payloadReader: async () =>
      Result.ok({
        text: "Nejvyšší soud rozhodl o dovolání.",
        ast: null,
        storedAst: { type: "absent" } as const,
      }),
  });

/** The proof drain, censusing the engine's documents; it applies a revision. */
const prove = async () =>
  await drainCorpusProjectionProofs({
    runInTransaction,
    client: {
      readIngestShardPositions: caughtUpShardPositions,
      aggregate: async ({ query }: { indexId: string; query: string }) =>
        Result.ok({
          projection_revisions: {
            buckets: Array.from(engineDocuments)
              .filter(([revision]) => query.includes(`"${revision}"`))
              .map(([key, { count }]) => ({ key, doc_count: count })),
            doc_count_error_upper_bound: 0,
            sum_other_doc_count: 0,
          },
        }),
    } satisfies Pick<
      CorpusIndexClient,
      "aggregate" | "readIngestShardPositions"
    >,
    log: createCorpusProjectionPublicationLog(),
    ...TARGET,
    scope: CORPUS_PROJECTION_GENERATION_SCOPE,
  });

/** One cleanup turn of what is due: claim, delete in the engine, record. */
const cleanUp = async (indexId: string) => {
  const claim = await runInTransaction(
    async (tx) =>
      await claimCorpusProjectionCleanupTx(tx, {
        ...TARGET,
        indexId,
        limit: 16,
        leaseMs: 60_000,
      }),
  );
  const leaseToken = claim.leases.at(0)?.leaseToken;
  if (leaseToken === undefined) {
    return claim;
  }
  const intentIds = claim.leases.map(({ intentId }) => intentId);
  for (const intentId of intentIds) {
    engineDocuments.delete(intentId);
  }
  await runInTransaction(
    async (tx) =>
      await recordCorpusProjectionDeleteTx(tx, {
        intentIds,
        indexId,
        leaseToken,
        deleteOpstamp: 1,
        deleteTaskCreatedAt: Temporal.Now.instant(),
      }),
  );
  return claim;
};

const desiredOf = async (entityId: string) =>
  (
    await db
      .select({
        desiredAction: corpusIndexProjectionStates.desiredAction,
        desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
        desiredFingerprint: corpusIndexProjectionStates.desiredFingerprint,
        desiredIndexId: corpusIndexProjectionStates.desiredIndexId,
        appliedAction: corpusIndexProjectionStates.appliedAction,
        appliedRevision: corpusIndexProjectionStates.appliedRevision,
      })
      .from(corpusIndexProjectionStates)
      .where(eq(corpusIndexProjectionStates.entityId, entityId))
  ).at(0) ?? panic(`No desired state for ${entityId}`);

/** The entity's revisions, oldest first. */
const revisionsOf = async (entityId: string) =>
  await db
    .select({
      id: corpusIndexProjectionIntents.id,
      status: corpusIndexProjectionIntents.status,
      epoch: corpusIndexProjectionIntents.epoch,
      fingerprint: corpusIndexProjectionIntents.fingerprint,
    })
    .from(corpusIndexProjectionIntents)
    .where(eq(corpusIndexProjectionIntents.entityId, entityId))
    .orderBy(asc(corpusIndexProjectionIntents.createdAt));

/** Settlement of `leases`, each read as a canonical mismatch. */
const settleMismatches = async (
  leases: Awaited<ReturnType<typeof reserveCorpusProjectionIntentsTx>>,
) =>
  await settleRejectedCorpusProjectionMaterials({
    runInTransaction,
    rejected: leases.map((lease) => ({
      lease,
      status: "canonical_input_mismatch" as const,
      reason: "projection reservation rejected: its canonical input differs",
    })),
    policy: { retryDelayMs: 5000, payloadRetryLimit: 3 },
  });

/** A canonical writer's step after it changed the decision's row. */
const synchronize = async (entityId: SafeId<"caseLawDecision">) =>
  await runInTransaction(async (tx) => {
    const subject = { family: "case_law", entityId } as const;
    const lock =
      (await lockActiveCorpusProjectionSourceTx(tx, subject)) ??
      panic("No active case-law projection");
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock,
      subject,
    });
  });

const bootstrap = async () =>
  await runInTransaction(
    async (tx) =>
      await bootstrapCorpusProjectionDesiredStateBatchTx(tx, {
        family: "case_law",
        generation: GENERATION,
        limit: 10,
      }),
  );

/** The decision's identifiers replaced by `count` of them. */
const storeIdentifiers = async (
  entityId: SafeId<"caseLawDecision">,
  count: number,
): Promise<void> => {
  await db
    .delete(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, entityId));
  await db
    .insert(caseLawDecisionIdentifiers)
    .values(identifiersOf(entityId, count));
};

/** The revision the cycle appended at the entity's current desired state. */
const expectProjected = async (entityId: string): Promise<void> => {
  const desired = await desiredOf(entityId);
  expect(desired.desiredAction).toBe("upsert");
  expect(
    (await revisionsOf(entityId)).filter(
      ({ status, epoch, fingerprint }) =>
        status === "append_committed" &&
        epoch === desired.desiredEpoch &&
        fingerprint === desired.desiredFingerprint,
    ),
  ).toHaveLength(1);
};

const statesOf = async () =>
  await db
    .select({
      entityId: corpusIndexProjectionStates.entityId,
      workStatus: corpusIndexProjectionStates.workStatus,
      retryNotBefore: corpusIndexProjectionStates.retryNotBefore,
      failureAttempts: corpusIndexProjectionStates.failureAttempts,
      lastFailureKind: corpusIndexProjectionStates.lastFailureKind,
      lastFailureMessage: corpusIndexProjectionStates.lastFailureMessage,
    })
    .from(corpusIndexProjectionStates)
    .orderBy(asc(corpusIndexProjectionStates.entityId));

const stateOf = async (entityId: string) =>
  (await statesOf()).find((state) => state.entityId === entityId) ??
  panic(`No desired state for ${entityId}`);

const rootHandle = (): CaseLawRootHandle =>
  asTestRaw<CaseLawRootHandle>({
    transaction: async <T>(fn: (tx: Transaction) => Promise<T>) =>
      await db.transaction(async (tx) => await fn(testTransaction(tx))),
    execute: async (query: Parameters<typeof db.execute>[0]) =>
      await db.execute(query),
  });

/** Reads through the production read-only wrapper; the command never writes. */
const readOnlyDatabase: WithCorpusDatabase = async (access, work) =>
  access === "read"
    ? Result.ok(
        await work(
          readOnlyHandles({
            rootDb: rootHandle(),
            ingestionDb: async () =>
              panic("the command uses no ingestion handle"),
          }).rootDb,
        ),
      )
    : panic("projection-quarantine must not ask for write access");

/** Reads through the read-only wrapper, writes on the root handle. */
const writableDatabase: WithCorpusDatabase = async (access, work) =>
  access === "read"
    ? await readOnlyDatabase(access, work)
    : Result.ok(await work(rootHandle()));

const corpusGeneration = async (
  args: readonly string[],
  withDatabase: WithCorpusDatabase = readOnlyDatabase,
) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCorpusGenerationCommand({
    args: [...args],
    withDatabase,
    write: (line) => {
      out.push(line);
    },
    writeError: (line) => {
      err.push(line);
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

/** The record the decision over the cap is quarantined under, by any path. */
const OVER_CAP_QUARANTINE = {
  ...CURRENT_CORPUS_PROJECTION_DERIVATION,
  reason: "identifier_count_exceeded",
  detail: `decision ${INVALID} has more than ${String(DECISION_IDENTIFIER_STORED_MAX_COUNT)} identifiers`,
} as const;

/** The event every path logs as it quarantines that decision. */
const QUARANTINED_EVENT = {
  generation: GENERATION,
  indexId: expect.any(String),
  entityId: INVALID,
  reason: "identifier_count_exceeded",
  ...CURRENT_CORPUS_PROJECTION_DERIVATION,
};

/** A requeued state has a fresh eligible shape, and reservation takes it. */
const expectRequeued = async (
  entityId: SafeId<"caseLawDecision">,
): Promise<void> => {
  // The shape of a fresh eligible state, as the states' work check admits.
  expect(await stateOf(entityId)).toEqual({
    entityId,
    workStatus: "eligible",
    retryNotBefore: null,
    failureAttempts: 0,
    lastFailureKind: null,
    lastFailureMessage: null,
  });
  const leases = await runInTransaction(
    async (tx) =>
      await reserveCorpusProjectionIntentsTx(tx, {
        ...TARGET,
        scope: { type: "subjects", entityIds: [entityId] },
        limit: 8,
        leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
      }),
  );
  expect(leases.map(({ entityId: leased }) => leased)).toEqual([entityId]);
};

const intentStatusesOf = async (entityIds: readonly string[]) =>
  (
    await db
      .select({ status: corpusIndexProjectionIntents.status })
      .from(corpusIndexProjectionIntents)
      .where(inArray(corpusIndexProjectionIntents.entityId, [...entityIds]))
  ).map(({ status }) => status);

// timeout: builds the PGlite schema from every migration.
beforeAll(async () => {
  client = await createTestPglite();
  await optOutOfCorpusProjectionSeedingGuard(client, {
    reason:
      "Stands up decisions and their desired states as fixtures, then writes identifiers past the cap without a writer, as a defective writer would leave them.",
  });
  db = drizzle({ client });
}, 120_000);

beforeEach(reset);

afterAll(async () => {
  await client.close();
});

describe("a row that cannot become projection input", () => {
  test("is quarantined while its batch mates append, and the next cycle passes it by", async () => {
    const warn = spyOn(logger, "warn");
    try {
      const first = await runCycle();
      expect(first).toMatchObject({
        status: "append_blocked",
        reserved: 3,
        accepted: 2,
        blocked: 1,
        quarantined: 1,
        retryScheduled: 0,
      });
      expect(await intentStatusesOf(HEALTHY)).toEqual([
        "append_committed",
        "append_committed",
      ]);
      expect(await intentStatusesOf([INVALID])).toEqual(["cancelled"]);
      const quarantined = await stateOf(INVALID);
      expect(quarantined).toMatchObject({
        workStatus: "blocked",
        retryNotBefore: null,
        failureAttempts: 1,
        lastFailureKind: "canonical_invalid",
      });
      expect(
        parseCorpusProjectionQuarantineMessage(
          quarantined.lastFailureMessage ?? panic("No failure message"),
        ),
      ).toEqual(OVER_CAP_QUARANTINE);
      expect(warn).toHaveBeenCalledWith(
        "corpus_projection.quarantined",
        QUARANTINED_EVENT,
      );

      const second = await runCycle();
      expect(second).toMatchObject({
        status: "idle",
        reserved: 0,
        quarantined: 0,
      });
      expect(await stateOf(INVALID)).toEqual(quarantined);
    } finally {
      warn.mockRestore();
    }
  });

  test("is counted by kind and listed for operators", async () => {
    await runCycle();
    const read = await runInTransaction(async (tx) => ({
      blocked: await countBlockedCorpusProjectionStatesTx(tx, TARGET),
      listed: await readQuarantinedCorpusProjectionStatesTx(tx, {
        ...TARGET,
        limit: 10,
      }),
    }));
    expect(read.blocked).toContainEqual({
      kind: "canonical_invalid",
      count: 1,
    });
    expect(
      read.blocked
        .filter(({ kind }) => kind !== "canonical_invalid")
        .every(({ count }) => count === 0),
    ).toBe(true);
    expect(read.listed).toEqual([
      {
        entityId: INVALID,
        indexId: expect.any(String),
        quarantine: OVER_CAP_QUARANTINE,
        message: expect.any(String),
        since: expect.any(Date),
      },
    ]);
  });

  test("is listed by the operator command, which only reads", async () => {
    await runCycle();
    const before = await statesOf();
    const listing = await corpusGeneration([
      "projection-quarantine",
      "--family",
      "case_law",
      "--generation",
      GENERATION,
    ]);
    expect(listing.code).toBe(0);
    expect(listing.err).toBe("");
    expect(listing.out).toContain("canonical_invalid=1");
    const row =
      listing.out.split("\n").find((line) => line.includes(INVALID)) ??
      panic(`The listing names no ${INVALID}`);
    expect(row.split(/\s+/u).slice(0, 6)).toEqual([
      GENERATION,
      expect.any(String),
      INVALID,
      "identifier_count_exceeded",
      String(CORPUS_PROJECTION_DERIVATION_REVISION),
      String(DECISION_IDENTIFIER_STORED_MAX_COUNT),
    ]);
    expect(await statesOf()).toEqual(before);

    const refused = await corpusGeneration([
      "projection-quarantine",
      "--family",
      "case_law",
      "--generation",
      GENERATION,
      "--apply",
    ]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(
      "projection-quarantine only reads; it takes no --apply or --dry-run.",
    );
  });

  test("is queued again once the derivation revision moves, and only then", async () => {
    await runCycle();
    const quarantined = await stateOf(INVALID);

    expect(
      await requeueQuarantinedCorpusProjectionStates({
        runInTransaction,
        ...TARGET,
        derivation: CURRENT_CORPUS_PROJECTION_DERIVATION,
      }),
    ).toBe(0);
    expect(await stateOf(INVALID)).toEqual(quarantined);

    expect(
      await requeueQuarantinedCorpusProjectionStates({
        runInTransaction,
        ...TARGET,
        derivation: {
          ...CURRENT_CORPUS_PROJECTION_DERIVATION,
          derivationRevision: CORPUS_PROJECTION_DERIVATION_REVISION + 1,
        },
      }),
    ).toBe(1);
    await expectRequeued(INVALID);
  });

  test("is queued again once the identifier cap moves, at the same revision", async () => {
    // Quarantined under the running cap; a release whose reader has another
    // cap, lower or higher, judges the row again.
    await runCycle();
    expect(
      parseCorpusProjectionQuarantineMessage(
        (await stateOf(INVALID)).lastFailureMessage ?? panic("No message"),
      )?.identifierCap,
    ).toBe(DECISION_IDENTIFIER_STORED_MAX_COUNT);
    expect(
      await requeueQuarantinedCorpusProjectionStates({
        runInTransaction,
        ...TARGET,
        derivation: {
          ...CURRENT_CORPUS_PROJECTION_DERIVATION,
          identifierCap: 32,
        },
      }),
    ).toBe(1);
    await expectRequeued(INVALID);
  });

  test("is quarantined by the ranking-signal drain while the decisions beside it reconcile and append", async () => {
    const warn = spyOn(logger, "warn");
    try {
      // The decision over the cap and a healthy one are both cited anew, which
      // moves their ranking signals, so the cycle's drain derives both in one
      // source batch.
      const mate = decisionId(1);
      const before = await desiredOf(mate);
      await db
        .update(caseLawDecisions)
        .set({ citationAuthority: 3 })
        .where(inArray(caseLawDecisions.id, [mate, INVALID]));
      expect(
        (
          await db
            .select({ decisionId: caseLawRankingSignalChanges.decisionId })
            .from(caseLawRankingSignalChanges)
        )
          .map(({ decisionId: queued }) => queued)
          .toSorted(),
      ).toEqual([mate, INVALID]);
      const cycle = await runCycle();
      // The drain wrote the mate's new desired state, and the cycle appended
      // that state, not the one before the change.
      const after = await desiredOf(mate);
      expect(after.desiredFingerprint).not.toBe(before.desiredFingerprint);
      expect(after.desiredEpoch).toBeGreaterThan(before.desiredEpoch);
      await expectProjected(mate);
      // The drain quarantined the row, so the cycle never reserves it.
      expect(cycle).toMatchObject({
        status: "completed",
        reserved: 2,
        accepted: 2,
        quarantined: 0,
      });
      expect(await intentStatusesOf(HEALTHY)).toEqual([
        "append_committed",
        "append_committed",
      ]);
      expect(await intentStatusesOf([INVALID])).toEqual([]);
      const quarantined = await stateOf(INVALID);
      expect(quarantined).toMatchObject({
        workStatus: "blocked",
        retryNotBefore: null,
        failureAttempts: 1,
        lastFailureKind: "canonical_invalid",
      });
      expect(
        parseCorpusProjectionQuarantineMessage(
          quarantined.lastFailureMessage ?? panic("No failure message"),
        ),
      ).toEqual(OVER_CAP_QUARANTINE);
      expect(warn).toHaveBeenCalledWith(
        "corpus_projection.quarantined",
        QUARANTINED_EVENT,
      );
      // Both changes are drained: the quarantined one waits on its row or
      // a new derivation, not on the queue.
      expect(await db.select().from(caseLawRankingSignalChanges)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  test("is quarantined by settlement re-derivation while the mismatch beside it is held", async () => {
    const warn = spyOn(logger, "warn");
    try {
      const leases = await runInTransaction(
        async (tx) =>
          await reserveCorpusProjectionIntentsTx(tx, {
            ...TARGET,
            scope: { type: "subjects", entityIds: [decisionId(1), INVALID] },
            limit: 8,
            leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
          }),
      );
      expect(leases.map(({ entityId }) => entityId).toSorted()).toEqual([
        decisionId(1),
        INVALID,
      ]);
      // Both read as canonical mismatches, so settlement re-derives both in
      // one repair batch.
      const settled = await settleMismatches(leases);
      expect(settled).toMatchObject({
        quarantined: 1,
        blocked: 1,
        retryScheduled: 1,
        mismatchHeld: 1,
      });
      expect(await stateOf(decisionId(1))).toMatchObject({
        workStatus: "retry_scheduled",
        lastFailureKind: "canonical_input_mismatch",
      });
      const quarantined = await stateOf(INVALID);
      expect(quarantined).toMatchObject({
        workStatus: "blocked",
        lastFailureKind: "canonical_invalid",
      });
      expect(
        parseCorpusProjectionQuarantineMessage(
          quarantined.lastFailureMessage ?? panic("No failure message"),
        ),
      ).toEqual(OVER_CAP_QUARANTINE);
      expect(warn).toHaveBeenCalledWith(
        "corpus_projection.quarantined",
        QUARANTINED_EVENT,
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("is quarantined by settlement while a mate at risk is repaired alone, reconciles its drift and appends", async () => {
    const mate = decisionId(1);
    // The mate is served: appended and proved.
    await runCycle([mate]);
    expect(await prove()).toMatchObject({ applied: 1 });
    const served = await desiredOf(mate);
    const servedRevision = served.appliedRevision ?? panic("No served copy");
    // Its content changes through the writer, and that change is leased
    // beside the decision over the cap.
    await db
      .update(caseLawDecisions)
      .set({ contentHash: "7".repeat(64) })
      .where(eq(caseLawDecisions.id, mate));
    await synchronize(mate);
    const leases = await runInTransaction(
      async (tx) =>
        await reserveCorpusProjectionIntentsTx(tx, {
          ...TARGET,
          scope: { type: "subjects", entityIds: [mate, INVALID] },
          limit: 8,
          leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
        }),
    );
    expect(leases.map(({ entityId }) => entityId).toSorted()).toEqual([
      mate,
      INVALID,
    ]);
    const leased = await desiredOf(mate);
    // As an earlier release's replacement preparation left it: the served
    // copy queued for cleanup while its state still names it. A repair that
    // moves the desired epoch two past the copy costs it its restore, so a
    // batch holds it at risk and it is repaired alone.
    const publishDelay = sql.raw(
      `(${String(corpusIndexAppendPublishDelayMs(CORPUS_INDEX_MANIFESTS[GENERATION]))} * interval '1 millisecond')`,
    );
    await db.execute(sql`
      UPDATE corpus_index_projection_intents
      SET status = 'cleanup_pending', lease_token = NULL, lease_expires_at = NULL,
          append_publish_barrier_at = append_committed_at + ${publishDelay},
          cleanup_not_before = GREATEST(
            clock_timestamp(),
            append_committed_at + ${publishDelay}
          ),
          last_error = NULL, updated_at = clock_timestamp()
      WHERE id = ${servedRevision} AND status = 'applied'
    `);
    // Drift: the content changes again by no writer, so the lease no longer
    // matches the row.
    await db
      .update(caseLawDecisions)
      .set({ contentHash: "8".repeat(64) })
      .where(eq(caseLawDecisions.id, mate));

    const settled = await settleMismatches(leases);

    expect(settled).toMatchObject({
      quarantined: 1,
      rederived: 1,
      mismatchHeld: 0,
    });
    // Repaired alone: the copy restored to readers, the drift written.
    expect(
      (await revisionsOf(mate)).find(({ id }) => id === servedRevision)?.status,
    ).toBe("applied");
    const repaired = await desiredOf(mate);
    expect(repaired.appliedRevision).toBe(servedRevision);
    expect(repaired.desiredEpoch).toBeGreaterThan(leased.desiredEpoch);
    expect(repaired.desiredFingerprint).not.toBe(leased.desiredFingerprint);
    expect(
      parseCorpusProjectionQuarantineMessage(
        (await stateOf(INVALID)).lastFailureMessage ?? panic("No message"),
      ),
    ).toEqual(OVER_CAP_QUARANTINE);

    // The next cycle appends the repaired state and passes the quarantined
    // decision by.
    expect(await runCycle([mate, INVALID])).toMatchObject({ quarantined: 0 });
    await expectProjected(mate);
    expect(await stateOf(INVALID)).toMatchObject({
      workStatus: "blocked",
      lastFailureKind: "canonical_invalid",
    });
  });

  test("seeded by the bootstrap, stays quarantined while its mates append, and a repair queues it once it derives again", async () => {
    await db.delete(corpusIndexProjectionStates).where(sql`true`);
    expect(await bootstrap()).toMatchObject({
      status: "advanced",
      seededCount: 3,
    });
    const seeded = await desiredOf(INVALID);
    expect(await stateOf(INVALID)).toMatchObject({
      workStatus: "blocked",
      lastFailureKind: "canonical_invalid",
    });

    expect(await runCycle()).toMatchObject({
      reserved: 2,
      accepted: 2,
      quarantined: 0,
    });
    for (const mate of HEALTHY) {
      // db-await-in-loop: two fixture decisions, read one at a time
      await expectProjected(mate);
    }
    expect(await intentStatusesOf([INVALID])).toEqual([]);
    expect(await stateOf(INVALID)).toMatchObject({
      workStatus: "blocked",
      lastFailureKind: "canonical_invalid",
    });

    // Its identifiers are repaired to exactly the cap: a repair derives it
    // and returns it to the queue under its derived desired state.
    await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT);
    const repaired = await runInTransaction(
      async (tx) =>
        await reconcileCorpusProjectionDesiredStatesTx(tx, [
          { family: "case_law", entityId: INVALID },
        ]),
    );
    expect(repaired.get(INVALID)).toMatchObject({
      type: "reconciled",
      outcome: { changed: true },
    });
    expect((await desiredOf(INVALID)).desiredFingerprint).not.toBe(
      seeded.desiredFingerprint,
    );
    expect(await stateOf(INVALID)).toEqual({
      entityId: INVALID,
      workStatus: "eligible",
      retryNotBefore: null,
      failureAttempts: 0,
      lastFailureKind: null,
      lastFailureMessage: null,
    });
    expect(await runCycle()).toMatchObject({ accepted: 1, quarantined: 0 });
    await expectProjected(INVALID);
  });

  test("is queued again when its record names a reason the derivation does not know", async () => {
    await runCycle();
    await db
      .update(corpusIndexProjectionStates)
      .set({
        lastFailureMessage: `derivation_revision=${String(CORPUS_PROJECTION_DERIVATION_REVISION)} identifier_cap=${String(DECISION_IDENTIFIER_STORED_MAX_COUNT)} retired_reason: refused`,
      })
      .where(eq(corpusIndexProjectionStates.entityId, INVALID));
    expect(
      await requeueQuarantinedCorpusProjectionStates({
        runInTransaction,
        ...TARGET,
        derivation: CURRENT_CORPUS_PROJECTION_DERIVATION,
      }),
    ).toBe(1);
    await expectRequeued(INVALID);
  });

  test("records a reason of any length within the message column, the record's prefix intact", async () => {
    const detail = "x".repeat(4096);
    await runInTransaction(
      async (tx) =>
        await quarantineCanonicalInvalidCorpusProjectionStatesTx(tx, {
          family: "case_law",
          refusals: [
            {
              generation: GENERATION,
              entityId: INVALID,
              invalid: { code: "derivation_panic", reason: detail },
            },
          ],
        }),
    );
    const message =
      (await stateOf(INVALID)).lastFailureMessage ?? panic("No message");
    expect(message).toHaveLength(2048);
    expect(parseCorpusProjectionQuarantineMessage(message)).toMatchObject({
      ...CURRENT_CORPUS_PROJECTION_DERIVATION,
      reason: "derivation_panic",
    });
    // A record the running derivation wrote: the requeue leaves it.
    expect(
      await requeueQuarantinedCorpusProjectionStates({
        runInTransaction,
        ...TARGET,
        derivation: CURRENT_CORPUS_PROJECTION_DERIVATION,
      }),
    ).toBe(0);
  });

  test("a failure of the reads themselves still fails the cycle", async () => {
    await db.execute(
      sql`ALTER TABLE case_law_decision_identifiers RENAME TO case_law_decision_identifiers_away`,
    );
    try {
      const cycle = await Result.tryPromise({
        try: async () => await runCycle(),
        catch: (cause: unknown) => cause,
      });
      expect(cycle.isErr()).toBe(true);
      expect(String(cycle.isErr() ? cycle.error : null)).toContain(
        "case_law_decision_identifiers",
      );
    } finally {
      await db.execute(
        sql`ALTER TABLE case_law_decision_identifiers_away RENAME TO case_law_decision_identifiers`,
      );
    }
    // The thrown cycle hands its reservations back: each waits a short
    // backoff, never charged toward a quarantine.
    expect(
      (await statesOf()).map(({ lastFailureKind, failureAttempts }) => ({
        lastFailureKind,
        failureAttempts,
      })),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        lastFailureKind: "handed_back",
        failureAttempts: 0,
      })),
    );
  });
});

/** The seed's fingerprint: no derivation produces it. */
const SEED_FINGERPRINT = "0".repeat(64);

/**
 * Runs `work` under the projection states' database guard, which the schema
 * push this file's database is built by leaves out: every desired write is
 * then judged as production judges it, a write of a state naming a stalled
 * copy refused included. The guard is dropped after, so the fixture resets
 * that follow write freely.
 */
const underStateGuard = async (work: () => Promise<void>): Promise<void> => {
  // Each test installs it anew: its earliest definition is not `OR REPLACE`.
  const guard = (await corpusProjectionMigrationDdl())
    .filter((ddl) => ddl.includes('"guard_corpus_index_projection_state"()'))
    .map((ddl) =>
      ddl.replace(/CREATE FUNCTION/u, "CREATE OR REPLACE FUNCTION"),
    );
  expect(guard.some((ddl) => /CREATE TRIGGER/u.test(ddl))).toBe(true);
  for (const ddl of guard) {
    // db-await-in-loop: DDL applies in migration order
    await db.execute(sql.raw(ddl));
  }
  try {
    await work();
  } finally {
    await db.execute(
      sql`DROP TRIGGER corpus_index_projection_states_guard ON corpus_index_projection_states`,
    );
  }
};

/** A requeue as a release under the next derivation revision runs it. */
const requeueUnderNextRevision = async () =>
  await requeueQuarantinedCorpusProjectionStates({
    runInTransaction,
    ...TARGET,
    derivation: {
      ...CURRENT_CORPUS_PROJECTION_DERIVATION,
      derivationRevision: CORPUS_PROJECTION_DERIVATION_REVISION + 1,
    },
  });

/** A source batch over `entityIds`, as the ranking-signal drain derives one. */
const synchronizeBatch = async (
  entityIds: readonly SafeId<"caseLawDecision">[],
) =>
  await runInTransaction(async (tx) => {
    const lock =
      (await lockActiveCorpusProjectionSourceByIdTx(tx, {
        family: "case_law",
        sourceId: SOURCE_ID,
      })) ?? panic("No active case-law projection");
    return await synchronizeLockedCaseLawProjectionBatchTx(tx, {
      lock,
      sourceId: SOURCE_ID,
      decisionIds: [...entityIds],
    });
  });

const setContentHash = async (
  entityId: SafeId<"caseLawDecision">,
  contentHash: string | null,
) => {
  await db
    .update(caseLawDecisions)
    .set({ contentHash })
    .where(eq(caseLawDecisions.id, entityId));
};

/** The decision served: its row derived at the cap, appended and proved. */
const serve = async (entityId: SafeId<"caseLawDecision">) => {
  await storeIdentifiers(entityId, DECISION_IDENTIFIER_STORED_MAX_COUNT);
  await synchronize(entityId);
  await runCycle([entityId]);
  expect(await prove()).toMatchObject({ applied: 1 });
  return (await desiredOf(entityId)).appliedRevision ?? panic("No served copy");
};

const revisionStatusOf = async (revision: string) =>
  (
    await db
      .select({ status: corpusIndexProjectionIntents.status })
      .from(corpusIndexProjectionIntents)
      .where(
        eq(
          corpusIndexProjectionIntents.id,
          toSafeId<"corpusIndexProjectionIntent">(revision),
        ),
      )
  ).at(0)?.status ?? panic(`No revision ${revision}`);

/**
 * The served copy queued for cleanup while its state still names it, as a
 * replacement's preparation leaves it once the desired state moved past it.
 */
const queueCleanupOf = async (revision: string) => {
  const publishDelay = sql.raw(
    `(${String(corpusIndexAppendPublishDelayMs(MANIFEST))} * interval '1 millisecond')`,
  );
  await db.execute(sql`
    UPDATE corpus_index_projection_intents
    SET status = 'cleanup_pending', lease_token = NULL, lease_expires_at = NULL,
        append_publish_barrier_at = append_committed_at + ${publishDelay},
        cleanup_not_before = GREATEST(
          clock_timestamp(),
          append_committed_at + ${publishDelay}
        ),
        last_error = NULL, updated_at = clock_timestamp()
    WHERE id = ${revision} AND status = 'applied'
  `);
};

/** The queued copy's delete committed, then stalled at the re-issue limit. */
const stallCleanupOf = async (revision: string) => {
  await db.execute(sql`
    UPDATE corpus_index_projection_intents
    SET status = 'cleanup_started', cleanup_started_at = cleanup_not_before,
        updated_at = clock_timestamp()
    WHERE id = ${revision} AND status = 'cleanup_pending'
  `);
  await db.execute(sql`
    UPDATE corpus_index_projection_intents
    SET status = 'cleanup_committed', delete_opstamp = 1,
        delete_task_created_at = cleanup_started_at,
        cleanup_attempts = cleanup_attempts + 1,
        updated_at = clock_timestamp()
    WHERE id = ${revision} AND status = 'cleanup_started'
  `);
  await db.execute(sql`
    UPDATE corpus_index_projection_intents
    SET status = 'cleanup_stalled', lease_token = NULL, lease_expires_at = NULL,
        last_error = 'cleanup stalled', updated_at = clock_timestamp()
    WHERE id = ${revision} AND status = 'cleanup_committed'
  `);
  expect(await revisionStatusOf(revision)).toBe("cleanup_stalled");
};

/** An operator's requeue of a stalled cleanup. */
const requeueStalledCleanupOf = async (revision: string) => {
  await db.execute(sql`
    UPDATE corpus_index_projection_intents
    SET status = 'cleanup_pending',
        cleanup_not_before = GREATEST(clock_timestamp(), append_publish_barrier_at),
        cleanup_started_at = NULL, delete_opstamp = NULL,
        delete_task_created_at = NULL, updated_at = clock_timestamp()
    WHERE id = ${revision} AND status = 'cleanup_stalled'
  `);
};

/** Every column of the decision's state in `generation`. */
const stateIn = async (entityId: string, generation: string) =>
  (
    await db
      .select()
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.entityId, entityId),
          eq(corpusIndexProjectionStates.generation, generation),
        ),
      )
  ).at(0) ?? panic(`No state for ${entityId} in ${generation}`);

const expectQuarantinedOnSeed = async () => {
  expect(await desiredOf(INVALID)).toMatchObject({
    desiredAction: "upsert",
    desiredFingerprint: SEED_FINGERPRINT,
    desiredIndexId: expect.any(String),
  });
  const state = await stateOf(INVALID);
  expect(state).toMatchObject({
    workStatus: "blocked",
    lastFailureKind: "canonical_invalid",
  });
  expect(
    parseCorpusProjectionQuarantineMessage(
      state.lastFailureMessage ?? panic("No failure message"),
    ),
  ).toEqual(OVER_CAP_QUARANTINE);
};

describe("a quarantine moves the refused generation's state alone", () => {
  test("a decision whose named copy's cleanup stalled is passed by and logged, and the batch beside it is written", async () => {
    await underStateGuard(async () => {
      const mate = decisionId(1);
      const served = await serve(INVALID);
      // A canonical change moves the desired state past the served copy, and
      // the copy's cleanup then stalls while the state still names it.
      await setContentHash(INVALID, "7".repeat(64));
      await synchronize(INVALID);
      await queueCleanupOf(served);
      await stallCleanupOf(served);
      // What the batch must not trip over: the guard refuses the state's
      // every write.
      const refused = await Result.tryPromise(
        async () =>
          await db.execute(sql`
          UPDATE corpus_index_projection_states
          SET updated_at = clock_timestamp()
          WHERE entity_id = ${INVALID}
        `),
      );
      expect(refused.isErr()).toBe(true);
      await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT + 1);
      await storeIdentifiers(mate, 2);
      const mateBefore = await desiredOf(mate);
      const held = await stateOf(INVALID);

      const warn = spyOn(logger, "warn");
      try {
        expect(await synchronizeBatch([mate, INVALID])).toEqual({
          quarantined: 0,
          held: 0,
        });
        expect(warn).toHaveBeenCalledWith("corpus_projection.quarantine_held", {
          generation: GENERATION,
          entityId: INVALID,
          reason: "identifier_count_exceeded",
          hold: "stalled_cleanup",
          ...CURRENT_CORPUS_PROJECTION_DERIVATION,
        });
      } finally {
        warn.mockRestore();
      }
      expect((await desiredOf(mate)).desiredFingerprint).not.toBe(
        mateBefore.desiredFingerprint,
      );
      expect(await stateOf(INVALID)).toEqual(held);

      // Once an operator requeues the cleanup, the next writer quarantines it.
      await requeueStalledCleanupOf(served);
      expect(await synchronizeBatch([mate, INVALID])).toEqual({
        quarantined: 1,
        held: 0,
      });
      await expectQuarantinedOnSeed();
      // Its copy stalls again: the requeue passes it by rather than failing.
      await stallCleanupOf(served);
      expect(await requeueUnderNextRevision()).toBe(0);
      await expectQuarantinedOnSeed();
    });
  });

  test("a source batch quarantines only the generation that refused the decision, never a retiring one it owes nothing", async () => {
    await underStateGuard(async () => {
      const retiring = CORPUS_INDEX_MANIFESTS.case_law_v7;
      await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT);
      await db.insert(corpusIndexGenerations).values({
        family: "case_law",
        generation: retiring.generation,
        cluster: "q09",
        manifestDigest: corpusIndexManifestDigest(retiring),
        status: "building",
      });
      await runInTransaction(
        async (tx) =>
          await ensureCorpusProjectionDesiredStateTx(
            tx,
            { family: "case_law", entityId: INVALID },
            retiring.generation,
          ),
      );
      await db
        .update(corpusIndexGenerations)
        .set({ status: "retiring" })
        .where(eq(corpusIndexGenerations.generation, retiring.generation));
      const kept = await stateIn(INVALID, retiring.generation);
      expect(kept).toMatchObject({
        desiredAction: "upsert",
        workStatus: "eligible",
      });
      await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT + 1);

      expect(await synchronizeBatch([INVALID])).toEqual({
        quarantined: 1,
        held: 0,
      });

      // The retiring generation takes erasures only, so its state is left as
      // it was; the building one is quarantined.
      expect(await stateIn(INVALID, retiring.generation)).toEqual(kept);
      expect(await stateIn(INVALID, GENERATION)).toMatchObject({
        desiredFingerprint: SEED_FINGERPRINT,
        workStatus: "blocked",
        lastFailureKind: "canonical_invalid",
      });
    });
  });

  test("settlement counts each generation's lease of one decision by its own state", async () => {
    const second = CORPUS_INDEX_MANIFESTS.case_law_v7.generation;
    // Within the cap while the second generation derives it.
    await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT);
    await db.insert(corpusIndexGenerations).values({
      family: "case_law",
      generation: second,
      cluster: "q09",
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS.case_law_v7,
      ),
      status: "building",
    });
    await runInTransaction(
      async (tx) =>
        await ensureCorpusProjectionDesiredStateTx(
          tx,
          { family: "case_law", entityId: INVALID },
          second,
        ),
    );
    const reserve = async (generation: string) =>
      (
        await runInTransaction(
          async (tx) =>
            await reserveCorpusProjectionIntentsTx(tx, {
              family: "case_law",
              generation,
              scope: { type: "subjects", entityIds: [INVALID] },
              limit: 8,
              leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
            }),
        )
      ).at(0) ?? panic(`No lease in ${generation}`);
    const leases = [await reserve(GENERATION), await reserve(second)];
    const refused = {
      code: "identifier_count_exceeded",
      reason: OVER_CAP_QUARANTINE.detail,
    } as const;
    // The second generation's state is already quarantined while its lease
    // is out: settlement holds that lease, but its state does not move.
    await runInTransaction(
      async (tx) =>
        await quarantineCanonicalInvalidCorpusProjectionStatesTx(tx, {
          family: "case_law",
          refusals: [
            { generation: second, entityId: INVALID, invalid: refused },
          ],
        }),
    );
    const before = await stateIn(INVALID, second);

    const settled = await settleRejectedCorpusProjectionMaterials({
      runInTransaction,
      rejected: leases.map((lease) => ({
        lease,
        status: "canonical_invalid" as const,
        code: refused.code,
        reason: refused.reason,
      })),
      policy: { retryDelayMs: 5000, payloadRetryLimit: 3 },
      // Both generations still refuse the row.
      rederive: async (_run, rederived) => ({
        reconciled: 0,
        unchanged: 0,
        held: 0,
        missing: 0,
        invalid: new Map(
          rederived.map(({ family, generation, entityId }) => [
            `${family}:${generation}:${entityId}`,
            refused,
          ]),
        ),
      }),
    });

    expect(settled).toMatchObject({ quarantined: 1, blocked: 1, cancelled: 1 });
    expect(await stateIn(INVALID, GENERATION)).toMatchObject({
      workStatus: "blocked",
      lastFailureKind: "canonical_invalid",
    });
    expect(await stateIn(INVALID, second)).toEqual(before);
  });

  test("settlement re-derives a row the read found invalid, and does not quarantine one a writer repaired since", async () => {
    const leases = await runInTransaction(
      async (tx) =>
        await reserveCorpusProjectionIntentsTx(tx, {
          ...TARGET,
          scope: { type: "subjects", entityIds: [INVALID] },
          limit: 8,
          leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
        }),
    );
    const lease = leases.at(0) ?? panic("No lease");
    const leased = await desiredOf(INVALID);
    // A canonical writer repairs the row after the read refused it: it
    // derives the desired state the lease carries again.
    await db
      .delete(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, INVALID));
    await synchronize(INVALID);

    const settled = await settleRejectedCorpusProjectionMaterials({
      runInTransaction,
      rejected: [
        {
          lease,
          status: "canonical_invalid",
          code: "identifier_count_exceeded",
          reason: OVER_CAP_QUARANTINE.detail,
        },
      ],
      policy: { retryDelayMs: 5000, payloadRetryLimit: 3 },
    });

    expect(settled).toMatchObject({ quarantined: 0, mismatchHeld: 1 });
    expect(await desiredOf(INVALID)).toEqual(leased);
    expect(await stateOf(INVALID)).toMatchObject({
      workStatus: "retry_scheduled",
      lastFailureKind: "canonical_input_mismatch",
    });
  });

  test("a served decision the drain quarantines is derived again after its requeue, its copy served until the new one lands", async () => {
    await underStateGuard(async () => {
      const served = await serve(INVALID);
      const before = await desiredOf(INVALID);
      // Cited anew while past the cap: the drain derives it and quarantines it.
      await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT + 1);
      await db
        .update(caseLawDecisions)
        .set({ citationAuthority: 3 })
        .where(eq(caseLawDecisions.id, INVALID));
      await runCycle();
      expect(await stateOf(INVALID)).toMatchObject({
        workStatus: "blocked",
        lastFailureKind: "canonical_invalid",
      });
      expect(await desiredOf(INVALID)).toMatchObject({
        desiredAction: "upsert",
        appliedRevision: served,
      });

      // A release under the next revision judges it again, and by then the
      // row derives: the requeue leaves work that derives it, and the cycles
      // append its new content while the old copy is served.
      await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT);
      expect(await requeueUnderNextRevision()).toBe(1);
      await runCycle();
      await runCycle();
      const after = await desiredOf(INVALID);
      expect(after.desiredFingerprint).not.toBe(before.desiredFingerprint);
      expect(after.desiredFingerprint).not.toBe(SEED_FINGERPRINT);
      await expectProjected(INVALID);
    });
  });

  test("a canonical writer records the quarantine of a generation that holds no state for the decision", async () => {
    await underStateGuard(async () => {
      const subject = { family: "case_law", entityId: INVALID } as const;
      const writers = [
        async () => {
          await synchronize(INVALID);
        },
        async () => {
          await runInTransaction(
            async (tx) =>
              await advanceCorpusProjectionDesiredStateTx(tx, subject),
          );
        },
      ];
      for (const write of writers) {
        // db-await-in-loop: two writers, each from a decision with no state
        await db
          .delete(corpusIndexProjectionStates)
          .where(eq(corpusIndexProjectionStates.entityId, INVALID));
        await write();
        await expectQuarantinedOnSeed();
        expect((await desiredOf(INVALID)).appliedRevision).toBeNull();
      }
      expect(await requeueUnderNextRevision()).toBe(1);
    });
  });

  test("a canonical writer quarantines a generation whose erasure the row no longer owes, the copy the erasure hid kept from readers", async () => {
    await underStateGuard(async () => {
      const served = await serve(INVALID);
      await setContentHash(INVALID, null);
      await synchronize(INVALID);
      expect(await desiredOf(INVALID)).toMatchObject({
        desiredAction: "erase",
        appliedRevision: served,
      });

      // Its content returns while it is past the cap.
      await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT + 1);
      await setContentHash(INVALID, "2".repeat(64));
      await synchronize(INVALID);

      await expectQuarantinedOnSeed();
      // The copy the erasure hid is retired, never served again.
      expect((await desiredOf(INVALID)).appliedRevision).toBeNull();
      expect(await revisionStatusOf(served)).toBe("cleanup_pending");
      expect(await requeueUnderNextRevision()).toBe(1);
    });
  });

  test("the operator command's help offers --apply and --dry-run only to the commands that take them", async () => {
    const help = await corpusGeneration(["--help"]);
    expect(help.code).toBe(0);
    const lines = help.out.split("\n");
    const applyAt = lines.findIndex((line) =>
      line.trimStart().startsWith("--apply"),
    );
    const headerAt = lines
      .slice(0, applyAt)
      .findLastIndex((line) => line.startsWith("Options ("));
    expect(headerAt).toBeGreaterThan(-1);
    const header = lines.slice(headerAt, applyAt).join(" ");
    expect(header).not.toContain("projection-quarantine");
    expect(header).not.toContain("parity");
    expect(header).toContain("requeue-stalled-cleanup");
    expect(
      lines
        .at(applyAt + 1)
        ?.trimStart()
        .startsWith("--dry-run"),
    ).toBe(true);
  });
});

/** The production guard on a state's desired change is in this database. */
const expectWorkGuardInstalled = async () => {
  const { rows } = await client.query<{ enabled: string }>(
    `SELECT t.tgenabled AS enabled
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'corpus_index_projection_states'
        AND t.tgname = 'corpus_index_projection_states_work_guard'`,
  );
  expect(rows).toEqual([{ enabled: "O" }]);
};

describe("a canonical writer quarantines a decision that already has an upsert state", () => {
  test("a source batch quarantines it beside its mates, and the requeue leaves it work", async () => {
    await expectWorkGuardInstalled();
    const mate = decisionId(1);
    // Derived before its identifiers passed the cap: an eligible upsert.
    expect(await desiredOf(INVALID)).toMatchObject({
      desiredAction: "upsert",
      appliedRevision: null,
    });
    expect((await desiredOf(INVALID)).desiredFingerprint).not.toBe(
      SEED_FINGERPRINT,
    );
    await setContentHash(mate, "7".repeat(64));
    const mateBefore = await desiredOf(mate);

    expect(await synchronizeBatch([mate, INVALID])).toEqual({
      quarantined: 1,
      held: 0,
    });

    await expectQuarantinedOnSeed();
    expect((await desiredOf(mate)).desiredFingerprint).not.toBe(
      mateBefore.desiredFingerprint,
    );
    expect((await stateOf(mate)).workStatus).toBe("eligible");
    expect(await requeueUnderNextRevision()).toBe(1);
    await expectRequeued(INVALID);
  });

  test("a source batch quarantines a served one, whose copy stays served until the requeue derives it again", async () => {
    await expectWorkGuardInstalled();
    const served = await serve(INVALID);
    await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT + 1);
    await setContentHash(INVALID, "7".repeat(64));

    expect(await synchronizeBatch([INVALID])).toEqual({
      quarantined: 1,
      held: 0,
    });

    await expectQuarantinedOnSeed();
    expect(await desiredOf(INVALID)).toMatchObject({
      appliedAction: "upsert",
      appliedRevision: served,
    });
    expect(await revisionStatusOf(served)).toBe("applied");
    expect(await requeueUnderNextRevision()).toBe(1);
    await expectRequeued(INVALID);
  });

  test("each single-subject writer quarantines it the same way", async () => {
    await expectWorkGuardInstalled();
    const subject = { family: "case_law", entityId: INVALID } as const;
    const writers = [
      async () => {
        await synchronize(INVALID);
      },
      async () => {
        await runInTransaction(
          async (tx) =>
            await advanceCorpusProjectionDesiredStateTx(tx, subject),
        );
      },
    ];
    for (const write of writers) {
      // db-await-in-loop: two writers, each over a derived upsert state
      await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT);
      await synchronize(INVALID);
      expect(await stateOf(INVALID)).toMatchObject({
        workStatus: "eligible",
        lastFailureKind: null,
      });
      expect((await desiredOf(INVALID)).desiredFingerprint).not.toBe(
        SEED_FINGERPRINT,
      );
      await storeIdentifiers(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT + 1);
      await setContentHash(INVALID, "7".repeat(64));

      await write();

      await expectQuarantinedOnSeed();
    }
    expect(await requeueUnderNextRevision()).toBe(1);
    await expectRequeued(INVALID);
  });
});

/**
 * A served decision whose desired state moved past its copy, the copy's
 * cleanup then stalled while the state still names it: the database guard
 * refuses the state's every write until an operator requeues the stall.
 */
const stallServedCopy = async (entityId: SafeId<"caseLawDecision">) => {
  const served = await serve(entityId);
  await setContentHash(entityId, "7".repeat(64));
  await synchronize(entityId);
  await queueCleanupOf(served);
  await stallCleanupOf(served);
  return served;
};

/** A second building generation, holding a desired state for `entityId`. */
const addBuildingGeneration = async (
  entityId: SafeId<"caseLawDecision">,
  generation: string,
) => {
  const manifest =
    Object.values(CORPUS_INDEX_MANIFESTS).find(
      (candidate) => candidate.generation === generation,
    ) ?? panic(`No manifest for ${generation}`);
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(manifest),
    status: "building",
  });
  await runInTransaction(
    async (tx) =>
      await ensureCorpusProjectionDesiredStateTx(
        tx,
        { family: "case_law", entityId },
        generation,
      ),
  );
};

/** The decision row's canonical projection epoch. */
const projectionEpochOf = async (entityId: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({ projectionEpoch: caseLawDecisions.projectionEpoch })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, entityId))
  ).at(0)?.projectionEpoch ?? panic(`No decision ${entityId}`);

/** The census of the generation's stalled cleanups. */
const stalledCleanupCensus = async () =>
  await runInTransaction(
    async (tx) => await countStalledCleanupCorpusProjectionTx(tx, TARGET),
  );

/** The states a stalled cleanup holds. */
const heldStalledCleanup = async () =>
  (await stalledCleanupCensus()).heldStates;

/** The event a canonical writer logs for each state it holds. */
const heldEvent = (entityId: string) => ({
  family: "case_law",
  generation: GENERATION,
  entityId,
  hold: "stalled_cleanup",
});

describe("a canonical write to a state that names a stalled copy", () => {
  test("the ranking-signal drain holds that state, writes the decisions beside it and drains every change", async () => {
    await underStateGuard(async () => {
      const held = decisionId(1);
      const mate = decisionId(3);
      await stallServedCopy(held);
      const heldBefore = await stateIn(held, GENERATION);
      const mateBefore = await desiredOf(mate);
      // Both are cited anew, which moves their ranking signals.
      await db
        .update(caseLawDecisions)
        .set({ citationAuthority: 3 })
        .where(inArray(caseLawDecisions.id, [held, mate]));

      const warn = spyOn(logger, "warn");
      try {
        expect(
          await drainCaseLawRankingSignalChanges({ runInTransaction }),
        ).toEqual({
          claimed: 2,
          reconciled: 2,
          dropped: 0,
          requeued: 0,
          quarantined: 0,
          held: 1,
        });
        expect(warn).toHaveBeenCalledWith(
          "corpus_projection.desired_state_held",
          heldEvent(held),
        );
      } finally {
        warn.mockRestore();
      }
      expect((await desiredOf(mate)).desiredFingerprint).not.toBe(
        mateBefore.desiredFingerprint,
      );
      expect(await stateIn(held, GENERATION)).toEqual(heldBefore);
      // The held decision's change is drained too: the requeue of the stall
      // re-derives it, so the queue's head never waits on it.
      expect(await db.select().from(caseLawRankingSignalChanges)).toEqual([]);
    });
  });

  test("a canonical batch writer holds that state and commits its canonical change and the rest of its batch", async () => {
    await underStateGuard(async () => {
      const held = decisionId(1);
      const mate = decisionId(3);
      await stallServedCopy(held);
      const heldBefore = await stateIn(held, GENERATION);
      const mateBefore = await desiredOf(mate);
      const changed = "8".repeat(64);

      await runInTransaction(async (tx) => {
        const lock =
          (await lockActiveCorpusProjectionSourceByIdTx(tx, {
            family: "case_law",
            sourceId: SOURCE_ID,
          })) ?? panic("No active case-law projection");
        await tx
          .update(caseLawDecisions)
          .set({ contentHash: changed })
          .where(inArray(caseLawDecisions.id, [held, mate]));
        await projectCaseLawDecisionsTx(tx, lock, [held, mate]);
      });

      expect(
        (
          await db
            .select({ contentHash: caseLawDecisions.contentHash })
            .from(caseLawDecisions)
            .where(inArray(caseLawDecisions.id, [held, mate]))
        ).map(({ contentHash }) => contentHash),
      ).toEqual([changed, changed]);
      expect((await desiredOf(mate)).desiredFingerprint).not.toBe(
        mateBefore.desiredFingerprint,
      );
      expect(await stateIn(held, GENERATION)).toEqual(heldBefore);
    });
  });

  test("a held state's drift does not move the decision's other generations on each later write", async () => {
    await underStateGuard(async () => {
      const held = decisionId(1);
      await stallServedCopy(held);
      const sibling = CORPUS_INDEX_MANIFESTS.case_law_v7.generation;
      await addBuildingGeneration(held, sibling);
      // A real change: the held state keeps its tuple, so it drifts from the
      // row from here on, and the sibling follows the change once.
      const siblingBefore = await stateIn(held, sibling);
      await setContentHash(held, "8".repeat(64));
      await synchronize(held);
      const heldState = await stateIn(held, GENERATION);
      const siblingState = await stateIn(held, sibling);
      expect(siblingState.desiredEpoch).toBe(siblingBefore.desiredEpoch + 1n);
      const epoch = await projectionEpochOf(held);

      // Each later write without a change finds the held state's drift; it
      // must not move the canonical epoch, and with it every other state.
      for (let write = 0; write < 3; write += 1) {
        // db-await-in-loop: each write follows the one before it
        await synchronize(held);
        // db-await-in-loop: the batch writer follows the subject writer
        await runInTransaction(async (tx) => {
          const lock =
            (await lockActiveCorpusProjectionSourceByIdTx(tx, {
              family: "case_law",
              sourceId: SOURCE_ID,
            })) ?? panic("No active case-law projection");
          await projectCaseLawDecisionsTx(tx, lock, [held]);
        });
      }
      expect(await projectionEpochOf(held)).toBe(epoch);
      expect(await stateIn(held, sibling)).toEqual(siblingState);
      expect(await stateIn(held, GENERATION)).toEqual(heldState);
    });
  });

  test("a write moves each generation's state once per change, and not at all without one", async () => {
    await underStateGuard(async () => {
      const entityId = decisionId(1);
      const sibling = CORPUS_INDEX_MANIFESTS.case_law_v7.generation;
      await addBuildingGeneration(entityId, sibling);
      const before = [
        await stateIn(entityId, GENERATION),
        await stateIn(entityId, sibling),
      ];
      const epoch = await projectionEpochOf(entityId);

      await synchronize(entityId);
      expect(await projectionEpochOf(entityId)).toBe(epoch);
      expect([
        await stateIn(entityId, GENERATION),
        await stateIn(entityId, sibling),
      ]).toEqual(before);

      await setContentHash(entityId, "8".repeat(64));
      await synchronize(entityId);
      await synchronize(entityId);
      expect(await projectionEpochOf(entityId)).toBe(epoch + 1n);
      expect(
        [
          await stateIn(entityId, GENERATION),
          await stateIn(entityId, sibling),
        ].map(({ desiredEpoch }) => desiredEpoch),
      ).toEqual(before.map(({ desiredEpoch }) => desiredEpoch + 1n));
    });
  });

  test("the operator requeue re-derives every held state, one revision per transaction and a bounded page at a time", async () => {
    await underStateGuard(async () => {
      const stalled = new Map<string, string>();
      for (const entityId of DECISIONS) {
        // db-await-in-loop: three fixture decisions, each served and stalled in turn
        stalled.set(entityId, await stallServedCopy(entityId));
      }
      // A canonical writer changes each row while the stall holds its state.
      const heldFingerprints = new Map<string, string | null>();
      for (const entityId of DECISIONS) {
        // db-await-in-loop: one canonical change per fixture decision
        await setContentHash(entityId, "9".repeat(64));
        // db-await-in-loop: the writer's own transaction per decision
        await synchronize(entityId);
        heldFingerprints.set(
          entityId,
          // db-await-in-loop: reads the state the writer held
          (await desiredOf(entityId)).desiredFingerprint,
        );
      }
      expect(await heldStalledCleanup()).toBe(3);

      const transactions: number[] = [];
      const counted = async <T>(work: (tx: Transaction) => Promise<T>) => {
        transactions.push(transactions.length);
        return await runInTransaction(work);
      };
      expect(
        await requeueStalledCorpusProjectionCleanups({
          runInTransaction: counted,
          ...TARGET,
          pageSize: 2,
        }),
      ).toEqual({ rederived: 3, requeued: 0, not_stalled: 0, pages: 2 });
      // Two page reads and one transaction per revision.
      expect(transactions).toHaveLength(5);
      // Each revision's transaction audits its move under the run's one id.
      const audits = await db
        .select({
          subject: systemAuditRuns.subject,
          counts: systemAuditRuns.counts,
        })
        .from(systemAuditRuns)
        .where(eq(systemAuditRuns.actor, "system:corpus-projection-requeue"));
      expect(audits.map(({ counts }) => counts)).toEqual([
        { requeuedCleanups: 1 },
        { requeuedCleanups: 1 },
        { requeuedCleanups: 1 },
      ]);
      expect(new Set(audits.map(({ subject }) => subject)).size).toBe(1);
      for (const entityId of DECISIONS) {
        expect(
          // db-await-in-loop: one fixture revision per decision
          await revisionStatusOf(stalled.get(entityId) ?? panic("No revision")),
        ).toBe("cleanup_pending");
        expect(
          // db-await-in-loop: one fixture state per decision
          (await desiredOf(entityId)).desiredFingerprint,
        ).not.toBe(heldFingerprints.get(entityId));
      }
      expect(await heldStalledCleanup()).toBe(0);
      // Nothing is left stalled: a rerun reads one empty page.
      expect(
        await requeueStalledCorpusProjectionCleanups({
          runInTransaction,
          ...TARGET,
        }),
      ).toEqual({ rederived: 0, requeued: 0, not_stalled: 0, pages: 0 });
      expect(await db.$count(systemAuditRuns)).toBe(3);
    });
  });

  test("the census counts the held states, and the operator command prints the count", async () => {
    await underStateGuard(async () => {
      expect(await heldStalledCleanup()).toBe(0);
      await stallServedCopy(decisionId(1));
      expect(await heldStalledCleanup()).toBe(1);
      const census = await corpusGeneration([
        "projection-quarantine",
        "--family",
        "case_law",
        "--generation",
        GENERATION,
      ]);
      expect(census.code).toBe(0);
      expect(census.out).toContain("held: stalled_cleanup=1 stalled_intents=1");
      // The requeue's dry run reports the same count and writes nothing.
      const dryRun = await corpusGeneration([
        "requeue-stalled-cleanup",
        "--family",
        "case_law",
        "--generation",
        GENERATION,
      ]);
      expect(dryRun.code).toBe(0);
      expect(dryRun.out).toContain("held: stalled_cleanup=1 stalled_intents=1");
      expect(await heldStalledCleanup()).toBe(1);
    });
  });

  test("the operator command's --apply requeues the stall, re-derives the held state and prints the delete re-issues the stall had spent", async () => {
    await underStateGuard(async () => {
      const held = decisionId(1);
      const stalled = await stallServedCopy(held);
      await db
        .update(corpusIndexProjectionIntents)
        .set({ deleteReissues: 2 })
        .where(
          eq(
            corpusIndexProjectionIntents.id,
            toSafeId<"corpusIndexProjectionIntent">(stalled),
          ),
        );
      await setContentHash(held, "9".repeat(64));
      await synchronize(held);
      const heldFingerprint = (await desiredOf(held)).desiredFingerprint;
      expect(await heldStalledCleanup()).toBe(1);

      const applied = await corpusGeneration(
        [
          "requeue-stalled-cleanup",
          "--family",
          "case_law",
          "--generation",
          GENERATION,
          "--apply",
        ],
        writableDatabase,
      );
      expect(applied).toEqual({
        code: 0,
        out: [
          `requeue-stalled-cleanup case_law/${GENERATION} (apply)`,
          "held: stalled_cleanup=1 stalled_intents=1",
          `requeued: revision=${stalled} entity=${held} rederived previous_delete_reissues=2`,
          "applied: 1 stalled cleanup(s) requeued, 1 state(s) re-derived, 0 already requeued meanwhile",
        ].join("\n"),
        err: "",
      });
      expect(
        await db
          .select({
            status: corpusIndexProjectionIntents.status,
            deleteReissues: corpusIndexProjectionIntents.deleteReissues,
          })
          .from(corpusIndexProjectionIntents)
          .where(
            eq(
              corpusIndexProjectionIntents.id,
              toSafeId<"corpusIndexProjectionIntent">(stalled),
            ),
          ),
      ).toEqual([{ status: "cleanup_pending", deleteReissues: 0 }]);
      expect((await desiredOf(held)).desiredFingerprint).not.toBe(
        heldFingerprint,
      );
      expect(await heldStalledCleanup()).toBe(0);
    });
  });

  test("the operator requeue holds the canonical row and the subject's states before it moves the revision", async () => {
    await underStateGuard(async () => {
      const held = decisionId(1);
      const stalled = await stallServedCopy(held);
      // A row this transaction locked carries its transaction id as xmax.
      const lockedHere = async (tx: Transaction) =>
        (
          await tx
            .select({
              decision: sql<boolean>`(
                SELECT decision.xmax::text
                FROM ${caseLawDecisions} decision
                WHERE decision.id = ${held}
              ) = (txid_current() % 4294967296)::text`,
              state: sql<boolean>`${corpusIndexProjectionStates}.xmax::text = (txid_current() % 4294967296)::text`,
            })
            .from(corpusIndexProjectionStates)
            .where(
              and(
                eq(corpusIndexProjectionStates.entityId, held),
                eq(corpusIndexProjectionStates.generation, GENERATION),
              ),
            )
        ).at(0) ?? panic(`No state for ${held}`);

      const requeued = await runInTransaction(
        async (tx) =>
          await synchronizeAfterStalledCleanupRequeueTx(tx, {
            subject: { family: "case_law", entityId: held },
            generation: GENERATION,
            // Stands in for the revision's lock and move, which come last.
            requeue: async (inner) => {
              const locks = await lockedHere(inner);
              await inner.execute(sql`
                UPDATE corpus_index_projection_intents
                SET status = 'cleanup_pending',
                    cleanup_not_before = GREATEST(clock_timestamp(), append_publish_barrier_at),
                    cleanup_started_at = NULL, delete_opstamp = NULL,
                    delete_task_created_at = NULL, updated_at = clock_timestamp()
                WHERE id = ${stalled} AND status = 'cleanup_stalled'
              `);
              return locks;
            },
          }),
      );
      expect(requeued).toEqual({
        outcome: "rederived",
        requeued: { decision: true, state: true },
      });
    });
  });

  test("a held upsert is re-derived by the requeue, and its new copy lands and replaces the stalled one", async () => {
    await underStateGuard(async () => {
      const held = decisionId(1);
      const stalled = await stallServedCopy(held);
      const indexId =
        (await desiredOf(held)).desiredIndexId ?? panic("No index");
      await setContentHash(held, "9".repeat(64));
      await synchronize(held);
      const heldState = await desiredOf(held);
      expect(heldState.appliedRevision).toBe(stalled);

      expect(
        await requeueStalledCorpusProjectionCleanups({
          runInTransaction,
          ...TARGET,
        }),
      ).toEqual({ rederived: 1, requeued: 0, not_stalled: 0, pages: 1 });
      const rederived = await desiredOf(held);
      expect(rederived.desiredFingerprint).not.toBe(
        heldState.desiredFingerprint,
      );
      // The stalled copy answers until the new one lands.
      expect(rederived.appliedRevision).toBe(stalled);

      await runCycle([held]);
      expect(await prove()).toMatchObject({ applied: 1 });
      const landed = await desiredOf(held);
      expect(landed.appliedRevision).not.toBeNull();
      expect(landed.appliedRevision).not.toBe(stalled);
      expect(await indexedCopyReads(held)).toEqual({
        current: true,
        appliedRevision: landed.appliedRevision,
      });

      // The requeued delete takes the old copy out of the engine.
      await cleanupDueNow(stalled);
      expect(
        (await cleanUp(indexId)).leases.map(({ intentId }) => intentId),
      ).toEqual([stalled]);
      expect([...engineDocuments.keys()]).toEqual([
        landed.appliedRevision ?? panic("No landed copy"),
      ]);
    });
  });

  test("settlement classification cancels the revision of a state whose copy stalled since its reservation, and classifies the rest", async () => {
    await underStateGuard(async () => {
      const held = decisionId(1);
      const mate = decisionId(3);
      const served = await serve(held);
      await setContentHash(held, "7".repeat(64));
      await synchronize(held);
      await setContentHash(mate, "8".repeat(64));
      await synchronize(mate);
      const leases = await runInTransaction(
        async (tx) =>
          await reserveCorpusProjectionIntentsTx(tx, {
            ...TARGET,
            scope: { type: "subjects", entityIds: [held, mate] },
            limit: 8,
            leaseMs: CORPUS_PROJECTION_LEASE_MAX_MS,
          }),
      );
      expect(leases.map(({ entityId }) => entityId).toSorted()).toEqual(
        [held, mate].toSorted(),
      );
      // The served copy's cleanup stalls while the replacement is reserved.
      await queueCleanupOf(served);
      await stallCleanupOf(served);
      const heldBefore = await stateIn(held, GENERATION);

      const warn = spyOn(logger, "warn");
      try {
        expect(
          await classifyCorpusProjectionReservationFailures({
            runInTransaction,
            failures: leases.map((lease) => ({
              lease,
              failure: {
                status: "retry_scheduled",
                kind: "payload_unavailable",
                retryDelayMs: 5000,
                maxAttempts: 3,
                message: "projection payload unavailable",
              },
            })),
          }),
        ).toMatchObject({
          retryScheduled: 1,
          blocked: 0,
          staleCancelled: 1,
          leaseLost: 0,
        });
        expect(warn).toHaveBeenCalledWith(
          "corpus_projection.desired_state_held",
          heldEvent(held),
        );
      } finally {
        warn.mockRestore();
      }
      expect(await stateOf(mate)).toMatchObject({
        workStatus: "retry_scheduled",
        lastFailureKind: "payload_unavailable",
      });
      expect(await stateIn(held, GENERATION)).toEqual(heldBefore);
      const heldLease =
        leases.find(({ entityId }) => entityId === held) ??
        panic("No lease of the held decision");
      expect(await revisionStatusOf(heldLease.intentId)).toBe("cancelled");
    });
  });
});

const scopedDb: ScopedDb = async (run) => await transactionScopedDb(db)(run);
const publicReadDb = asTestRaw<CaseLawPublicReadDb>(
  async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
    await withPublicLawReaderRole(
      db,
      async (roleTx) =>
        await read(asTestRaw<CaseLawPublicReadTransaction>(roleTx)),
    ),
);
const resolveConfig: NonNullable<
  Parameters<typeof indexDecision>[2]
>["resolveConfig"] = async () => ({
  regconfig: "simple",
  useUnaccent: false,
});

/** Which of `ids` each public read still finds. */
const publicReads = async (ids: readonly SafeId<"caseLawDecision">[]) => {
  const lookup: string[] = [];
  for (const id of ids) {
    // db-await-in-loop: one read-role transaction at a time on PGlite
    const found = await withRedistributableSubject(
      publicReadDb,
      "pages",
      { kind: "id", id },
      async (subject) => subject.id,
    );
    if (found !== null) {
      lookup.push(found);
    }
  }
  return {
    // The decision page and every public lookup by id pass this gate.
    lookup: lookup.toSorted(),
    // pg-fts search answers from its documents.
    pgFts: (
      await db
        .select({ id: caseLawSearchDocuments.decisionId })
        .from(caseLawSearchDocuments)
        .where(inArray(caseLawSearchDocuments.decisionId, [...ids]))
    )
      .map(({ id }) => id)
      .toSorted(),
    // Corpus-index search accepts a hit only on a served projection of a
    // published decision.
    corpusIndex: (
      await db
        .select({ id: publishedCaseLawDecisions.id })
        .from(publishedCaseLawDecisions)
        .where(
          and(
            inArray(publishedCaseLawDecisions.id, [...ids]),
            servedCaseLawCorpusProjection(GENERATION),
          ),
        )
    )
      .map(({ id }) => id)
      .toSorted(),
    // What the engine holds of them.
    engine: indexedEntityIds().filter((id) => ids.some((it) => it === id)),
  };
};

/**
 * What the index-backed reads take of the decision's copy: the research
 * read's acceptance (`currentCaseLawCorpusProjection`) and the revision a
 * search page or provider row reads its snippet and passages from
 * (`caseLawCorpusAppliedRevision`).
 */
const indexedCopyReads = async (id: SafeId<"caseLawDecision">) => {
  const row = (
    await db
      .select({
        current: sql<boolean>`${currentCaseLawCorpusProjection(GENERATION)}`,
        appliedRevision: caseLawCorpusAppliedRevision(GENERATION),
      })
      .from(publishedCaseLawDecisions)
      .where(eq(publishedCaseLawDecisions.id, id))
  ).at(0);
  return row ?? panic(`Decision ${id} is not published`);
};

/** The event a canonical writer logs for each erasure over a stalled copy. */
const stalledCopyErasedEvent = (entityId: string) => ({
  family: "case_law",
  generation: GENERATION,
  entityId,
  awaits: "stalled_cleanup_requeue",
});

/**
 * The requeued delete of `revision` (every queued delete when omitted) due
 * now, its publish barrier passed.
 */
const cleanupDueNow = async (revision?: string) => {
  await travelCorpusProjectionClock(client, async () => {
    await db.execute(sql`
      UPDATE corpus_index_projection_intents
      SET append_publish_barrier_at = append_committed_at,
          cleanup_not_before = append_committed_at
      WHERE status = 'cleanup_pending'
        AND (${revision ?? null}::uuid IS NULL OR id = ${revision ?? null}::uuid)
    `);
  });
};

describe("a canonical erasure of a state that names a stalled copy", () => {
  let fakeS3: FakeS3;
  beforeAll(() => {
    fakeS3 = startFakeS3();
  });
  afterAll(() => {
    fakeS3.stop();
  });

  test("is never held: an emptied decision's erasure commits, and no index-backed read serves the stalled copy from that commit", async () => {
    await underStateGuard(async () => {
      const erased = decisionId(1);
      const stalled = await stallServedCopy(erased);
      const indexId =
        (await desiredOf(erased)).desiredIndexId ?? panic("No index");
      // Before the erasure the stalled copy answers search.
      expect(await publicReads([erased])).toMatchObject({
        lookup: [erased],
        corpusIndex: [erased],
        engine: [erased],
      });
      expect(await indexedCopyReads(erased)).toEqual({
        current: false,
        appliedRevision: stalled,
      });

      const warn = spyOn(logger, "warn");
      try {
        await setContentHash(erased, null);
        await synchronize(erased);
        expect(warn).toHaveBeenCalledWith(
          "corpus_projection.stalled_copy_erased",
          stalledCopyErasedEvent(erased),
        );
        expect(warn).not.toHaveBeenCalledWith(
          "corpus_projection.desired_state_held",
          heldEvent(erased),
        );
      } finally {
        warn.mockRestore();
      }
      expect(await desiredOf(erased)).toMatchObject({
        desiredAction: "erase",
        desiredFingerprint: null,
        appliedAction: null,
        appliedRevision: null,
      });
      expect(await revisionStatusOf(stalled)).toBe("cleanup_stalled");
      // Nothing is held any more, but the stalled revision is still counted,
      // so the operator surfaces still call for the requeue.
      expect(await stalledCleanupCensus()).toEqual({
        heldStates: 0,
        stalledCleanupIntents: 1,
      });
      for (const command of [
        "projection-quarantine",
        "requeue-stalled-cleanup",
      ]) {
        // db-await-in-loop: two read-only operator commands, one at a time
        const surface = await corpusGeneration([
          command,
          "--family",
          "case_law",
          "--generation",
          GENERATION,
        ]);
        expect(surface.code).toBe(0);
        expect(surface.out).toContain(
          "held: stalled_cleanup=0 stalled_intents=1",
        );
      }
      // Only the projection erases it: the row stays published, so a lookup
      // by id still opens it from the canonical row, while no read that
      // takes the index's copy accepts it, though the engine still holds it.
      expect(await publicReads([erased])).toMatchObject({
        lookup: [erased],
        corpusIndex: [],
        engine: [erased],
      });
      expect(await indexedCopyReads(erased)).toEqual({
        current: false,
        appliedRevision: null,
      });

      // The erasure waits on the stall; the requeue's delete removes the copy.
      expect(
        (
          await runInTransaction(
            async (tx) =>
              await advanceCorpusProjectionErasuresTx(tx, {
                ...TARGET,
                limit: 8,
              }),
          )
        ).appliedEntityIds,
      ).toEqual([]);
      expect(
        await requeueStalledCorpusProjectionCleanups({
          runInTransaction,
          ...TARGET,
        }),
      ).toEqual({ rederived: 1, requeued: 0, not_stalled: 0, pages: 1 });
      expect(await desiredOf(erased)).toMatchObject({
        desiredAction: "erase",
        appliedRevision: null,
      });
      expect(await stalledCleanupCensus()).toEqual({
        heldStates: 0,
        stalledCleanupIntents: 0,
      });
      await cleanupDueNow(stalled);
      expect(
        (await cleanUp(indexId)).leases.map(({ intentId }) => intentId),
      ).toEqual([stalled]);
      expect((await publicReads([erased])).engine).toEqual([]);
    });
  });

  test("is never held: a redaction commits, and every public read drops the decision while the stalled copy waits for its requeue", async () => {
    await underStateGuard(async () => {
      const erased = decisionId(1);
      expect(
        Result.isOk(await indexDecision(erased, scopedDb, { resolveConfig })),
      ).toBe(true);
      const stalled = await stallServedCopy(erased);
      const indexId =
        (await desiredOf(erased)).desiredIndexId ?? panic("No index");
      expect(await publicReads([erased])).toEqual({
        lookup: [erased],
        pgFts: [erased],
        corpusIndex: [erased],
        engine: [erased],
      });

      const outcome = await redactCaseLawDecision({
        reason: "takedown",
        decisionId: erased,
        scopedDb,
      });
      expect(Result.isOk(outcome) && outcome.value.type).toBe("redacted");
      expect(await desiredOf(erased)).toMatchObject({
        desiredAction: "erase",
        appliedAction: null,
        appliedRevision: null,
      });
      expect(await revisionStatusOf(stalled)).toBe("cleanup_stalled");
      expect(await publicReads([erased])).toEqual({
        lookup: [],
        pgFts: [],
        corpusIndex: [],
        engine: [erased],
      });

      expect(
        await requeueStalledCorpusProjectionCleanups({
          runInTransaction,
          ...TARGET,
        }),
      ).toEqual({ rederived: 1, requeued: 0, not_stalled: 0, pages: 1 });
      await cleanupDueNow(stalled);
      expect(
        (await cleanUp(indexId)).leases.map(({ intentId }) => intentId),
      ).toEqual([stalled]);
      expect(await publicReads([erased])).toEqual({
        lookup: [],
        pgFts: [],
        corpusIndex: [],
        engine: [],
      });
    });
  });
});

describe("a decision over the cap", () => {
  let fakeS3: FakeS3;
  beforeAll(() => {
    fakeS3 = startFakeS3();
  });
  afterAll(() => {
    fakeS3.stop();
  });

  test("is erased from the index and every public read, quarantined or never quarantined", async () => {
    const served = decisionId(3);
    const both = [INVALID, served].toSorted();
    for (const id of DECISIONS) {
      // db-await-in-loop: three fixture decisions indexed for pg-fts search
      expect(
        Result.isOk(await indexDecision(id, scopedDb, { resolveConfig })),
      ).toBe(true);
    }
    // The cycle appends what it can and quarantines the decision over the
    // cap; the proof applies what was appended.
    expect(await runCycle()).toMatchObject({ accepted: 2, quarantined: 1 });
    expect(await prove()).toMatchObject({ applied: 2 });
    const { desiredIndexId } = await desiredOf(served);
    // The served decision's identifiers then grow past the cap. Nothing
    // derives it, so it is never quarantined and its copy stays served.
    await storeIdentifiers(served, DECISION_IDENTIFIER_STORED_MAX_COUNT + 1);
    expect(await stateOf(served)).toMatchObject({ lastFailureKind: null });
    expect(await publicReads(both)).toEqual({
      lookup: both,
      pgFts: both,
      corpusIndex: [served],
      engine: [served],
    });

    for (const decision of both) {
      // db-await-in-loop: each redaction fences and erases one decision
      const outcome = await redactCaseLawDecision({
        reason: "takedown",
        decisionId: decision,
        scopedDb,
      });
      expect(Result.isOk(outcome) && outcome.value.type).toBe("redacted");
    }

    // Both owe the erasure, whatever their identifiers; the quarantined one
    // is returned to the queue as erase work.
    for (const decision of both) {
      // db-await-in-loop: two fixture decisions, read one at a time
      expect(await desiredOf(decision)).toMatchObject({
        desiredAction: "erase",
        desiredFingerprint: null,
        desiredIndexId: null,
      });
    }
    expect(await stateOf(INVALID)).toMatchObject({
      workStatus: "eligible",
      lastFailureKind: null,
      lastFailureMessage: null,
    });
    const erased = await runInTransaction(
      async (tx) =>
        await advanceCorpusProjectionErasuresTx(tx, { ...TARGET, limit: 8 }),
    );
    expect(erased.claimedCount).toBe(2);
    // The engine published the copy as it committed it, so its cleanup
    // fence is already behind.
    await cleanupDueNow();
    expect(
      (await cleanUp(desiredIndexId ?? panic("No index"))).leases,
    ).toHaveLength(1);
    // Nothing is left to append or to quarantine.
    expect(await runCycle()).toMatchObject({ reserved: 0, quarantined: 0 });
    for (const decision of both) {
      // db-await-in-loop: two fixture decisions, read one at a time
      expect((await desiredOf(decision)).appliedRevision).toBeNull();
    }
    expect(await publicReads(both)).toEqual({
      lookup: [],
      pgFts: [],
      corpusIndex: [],
      engine: [],
    });
    // A pg-fts rebuild does not bring them back.
    for (const decision of both) {
      // db-await-in-loop: two fixture decisions re-indexed one at a time
      expect(
        Result.isOk(await indexDecision(decision, scopedDb, { resolveConfig })),
      ).toBe(true);
    }
    expect((await publicReads(both)).pgFts).toEqual([]);
  });
});

describe("readCaseLawMaterialIdentifiersTx", () => {
  test("bounds each decision's identifiers on its own, one past the cap", async () => {
    await db
      .insert(caseLawDecisionIdentifiers)
      .values(identifiersOf(decisionId(1), 2));
    const read = await runInTransaction(
      async (tx) => await readCaseLawMaterialIdentifiersTx(tx, [...DECISIONS]),
    );
    // Ordered by decision, then type and value: the projection input's order.
    // The decision past the cap is read to one identifier past it, the
    // others whole.
    const expected = (decision: string, count: number) =>
      identifiersOf(decision, count).map(({ type, value }) => ({
        decisionId: decision,
        type,
        value,
      }));
    expect(read).toEqual([
      ...expected(decisionId(1), 2),
      ...expected(INVALID, DECISION_IDENTIFIER_STORED_MAX_COUNT + 1),
    ]);
  });
});

test("the blocked states' partial index can answer the requeue's walk", async () => {
  // A fixture this small is read sequentially by choice; with that choice
  // taken away, the plan shows the walk's predicate matches the index's.
  const plan = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    return await tx.execute<{ "QUERY PLAN": string }>(sql`
      EXPLAIN SELECT entity_id FROM corpus_index_projection_states
      WHERE family = 'case_law' AND generation = ${GENERATION}
        AND work_status = 'blocked'
        AND last_failure_kind = 'canonical_invalid'
      ORDER BY entity_id
      LIMIT 64
    `);
  });
  expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
    "corpus_index_projection_states_blocked_idx",
  );
});
