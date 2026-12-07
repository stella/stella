import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { rootDb } from "@/api/db/root";
import {
  documentNamingRuns,
  documentProcessingRuns,
  documentUnderstandingRecords,
  entityVersions,
  extractedContent,
  fields,
  legalLists,
  workspaces,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import {
  DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
  DOCUMENT_OCR_PROCESSOR_VERSION,
} from "@/api/lib/document-processing-contract";
import {
  createDocumentProcessingReconciliationPhases,
  DOCUMENT_PROCESSING_RECONCILIATION_PHASE_FEEDS,
  runDocumentProcessingReconciliationPhases,
} from "@/api/lib/document-processing-queue";
import type { DocumentProcessingReconciliationDependencies } from "@/api/lib/document-processing-queue";
import { DOCUMENT_STRUCTURE_VERSION } from "@/api/lib/document-understanding/layers";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * The reconciliation phase order is only correct if the edge map it is
 * ordered against describes what the phases really do. That map is a
 * reading of each phase's writes against every phase's selection
 * predicate, which is exactly the kind of mirror that drifts.
 *
 * This drives the real phases against a database: seed one phase's input,
 * run it, record the rows it wrote, then run another phase and see whether
 * it takes any of them. The observed edges must equal the declared ones,
 * and the order the worker runs must place every producer ahead of every
 * phase it feeds.
 */

const SETTLED_BEFORE_MS = 10 * 60 * 1000;
const STALE_LEASE_MS = 60 * 60 * 1000;
/** Older than the deadline-scout dispatch lease, which is its own timeout. */
const STALE_DEADLINE_SCOUT_LEASE_MS = 10 * 60 * 1000;
/** Older than the document naming claim lease. */
const STALE_NAMING_LEASE_MS = 10 * 60 * 1000;
const EXTRACTABLE_FILE = {
  encrypted: false,
  fileName: "scan.pdf",
  id: "",
  mimeType: "application/pdf",
  pdfFileId: null,
  sha256Hex: "c".repeat(64),
  sizeBytes: 64,
  type: "file" as const,
  version: 1 as const,
};

let testDb: TestDatabase;
let ids: TestIds;
/** Flipped by the outage test; the repair phase is the only phase that asks. */
let redisAvailable = true;
let phases: ReturnType<typeof createDocumentProcessingReconciliationPhases>;

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  const dependencies = {
    broadcastWorkspaceResourceUpdated: () => undefined,
    database: asTestRaw<typeof rootDb>(testDb),
    enqueueDocumentDeadlineScout: async () => undefined,
    enqueueDocumentNaming: async () => undefined,
    enqueueDocumentProcessingRun: async () => undefined,
    enqueueDocumentDescriptionRun: async () => undefined,
    indexEntity: async () => undefined,
    now: () => Date.now(),
    readRepairScanCursor: async () => null,
    readyRepairCursor: async () => {
      if (!redisAvailable) {
        throw new Error("redis unavailable");
      }
    },
    // Every fixture re-runs repair against rows it just seeded, so the
    // sweep here never rests between passes.
    repairPassMemo: {
      completedAt: () => null,
      recordCompleted: () => undefined,
    },
    // Likewise the structure census reads its page on every run.
    structureCensusPassMemo: {
      completedAt: () => null,
      recordCompleted: () => undefined,
    },
    // And the description census.
    descriptionCensusPassMemo: {
      completedAt: () => null,
      recordCompleted: () => undefined,
    },
    writeRepairScanCursor: async () => true,
  } satisfies DocumentProcessingReconciliationDependencies;
  phases = createDocumentProcessingReconciliationPhases(dependencies);
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

const insertRun = async (
  run: Partial<typeof documentProcessingRuns.$inferInsert>,
) =>
  await testDb.insert(documentProcessingRuns).values({
    entityId: ids.entityA1,
    entityVersionId: ids.entityVersionA1,
    fieldId: ids.fileFieldA1,
    id: toSafeId<"documentProcessingRun">(Bun.randomUUIDv7()),
    kind: "ocr",
    organizationId: ids.orgA,
    processorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
    requestedBy: null,
    requestSource: "upload",
    sourceFileId: ids.fileObjectA1,
    sourceSha256Hex: EXTRACTABLE_FILE.sha256Hex,
    workspaceId: ids.wsA1,
    ...run,
  });

const past = (ms: number) => new Date(Date.now() - ms);

/** The file's structure, recorded at the current builder version. */
const insertStructure = async () =>
  await testDb.insert(documentUnderstandingRecords).values({
    entityId: ids.entityA1,
    entityVersionId: ids.entityVersionA1,
    fieldId: ids.fileFieldA1,
    id: toSafeId<"documentUnderstandingRecord">(Bun.randomUUIDv7()),
    organizationId: ids.orgA,
    sourceFileId: ids.fileObjectA1,
    sourceSha256Hex: EXTRACTABLE_FILE.sha256Hex,
    structureBuiltAt: past(1000),
    structureCiphertext: Buffer.from("sealed structure"),
    structureIv: Buffer.alloc(12),
    structureSource: "native",
    structureVersion: DOCUMENT_STRUCTURE_VERSION,
    workspaceId: ids.wsA1,
  });

/**
 * Every transition a phase can make, as the state its input must be in
 * for the phase to make it. One fixture per transition, so a declared edge
 * that nothing produces shows up as an unobserved edge.
 */
const FIXTURES = [
  {
    label: "deadline-scout returns an expired scout dispatch to pending",
    producer: "deadline-scout",
    seed: async () => {
      // A succeeded run is the only state a scout dispatch can be claimed
      // from, and no other phase selects one, so this fixture's rows can
      // only ever be taken by a phase that reads the scout columns.
      await insertRun({
        deadlineScoutAttemptCount: 1,
        deadlineScoutClaimedAt: past(STALE_DEADLINE_SCOUT_LEASE_MS),
        deadlineScoutStatus: "running",
        finishedAt: past(STALE_DEADLINE_SCOUT_LEASE_MS),
        status: "succeeded",
      });
    },
  },
  {
    label: "document-naming returns an expired naming claim to pending",
    producer: "document-naming",
    seed: async () => {
      const id = toSafeId<"documentProcessingRun">(Bun.randomUUIDv7());
      await insertRun({
        id,
        finishedAt: past(STALE_NAMING_LEASE_MS),
        status: "succeeded",
      });
      await testDb.insert(documentNamingRuns).values({
        attempt: 1,
        claimedAt: past(STALE_NAMING_LEASE_MS),
        entityId: ids.entityA1,
        entityVersionId: ids.entityVersionA1,
        id,
        organizationId: ids.orgA,
        sourceName: "scan.pdf",
        status: "running",
        workspaceId: ids.wsA1,
      });
    },
  },
  {
    label: "repair inserts a run for an unprocessed file field",
    producer: "repair",
    seed: async () => {
      // No projection: the insert is a queued run rather than a failed
      // search-index one.
      await testDb
        .delete(extractedContent)
        .where(eq(extractedContent.entityId, ids.entityA1));
    },
  },
  {
    label: "repair inserts a search-index failure where a projection exists",
    producer: "repair",
    seed: async () => {
      await insertStructure();
    },
  },
  {
    label: "repair inserts a search-index failure for a file without structure",
    producer: "repair",
    seed: async () => undefined,
  },
  {
    label: "structure-census requests the structure of a processed file",
    producer: "structure-census",
    seed: async () => {
      // Processed, and with no record: the census asks for its structure.
      await insertRun({
        finishedAt: past(SETTLED_BEFORE_MS),
        kind: "native-extraction",
        processorVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
        status: "succeeded",
      });
    },
  },
  {
    label:
      "description-census requests the description of a file in an active matter",
    producer: "description-census",
    seed: async () => {
      // A recorded structure in a matter with an active AVT view.
      await insertStructure();
      await testDb.insert(legalLists).values({
        id: toSafeId<"legalList">(Bun.randomUUIDv7()),
        workspaceId: ids.wsA1,
        name: "Claims",
      });
    },
  },
  {
    label: "retry requeues a retryable automatic failure",
    producer: "retry",
    seed: async () => {
      await insertRun({
        attemptCount: 1,
        errorCode: "processing_failed",
        nextAttemptAt: past(1000),
        status: "failed",
      });
    },
  },
  {
    label: "stale-lease requeues an expired lease",
    producer: "stale-lease",
    seed: async () => {
      await insertRun({
        attemptCount: 1,
        claimedAt: past(STALE_LEASE_MS),
        claimedBy: "worker-gone",
        status: "running",
      });
    },
  },
  {
    label: "stale-lease returns an expired search-index replay to failed",
    producer: "stale-lease",
    seed: async () => {
      await insertRun({
        attemptCount: 1,
        claimedAt: past(STALE_LEASE_MS),
        claimedBy: "worker-gone",
        errorCode: "search_index_failed",
        status: "running",
      });
    },
  },
  {
    label: "reindex recovers a pre-schedule failed search index",
    producer: "reindex",
    seed: async () => {
      await insertStructure();
      await insertRun({
        attemptCount: 0,
        errorCode: "search_index_failed",
        nextAttemptAt: null,
        status: "failed",
      });
    },
  },
  {
    label: "retry reprocesses a failed search index that has no structure",
    producer: "retry",
    seed: async () => {
      await insertRun({
        attemptCount: 0,
        errorCode: "search_index_failed",
        nextAttemptAt: null,
        status: "failed",
      });
    },
  },
  {
    label: "delivery hands a scheduled run to the queue",
    producer: "delivery",
    seed: async () => {
      await insertRun({ nextAttemptAt: past(1000), status: "queued" });
    },
  },
] as const;

const resetFixtureState = async () => {
  redisAvailable = true;
  await testDb
    .delete(documentNamingRuns)
    .where(eq(documentNamingRuns.organizationId, ids.orgA));
  await testDb
    .delete(documentProcessingRuns)
    .where(eq(documentProcessingRuns.organizationId, ids.orgA));
  await testDb
    .delete(documentUnderstandingRecords)
    .where(eq(documentUnderstandingRecords.organizationId, ids.orgA));
  await testDb.delete(legalLists).where(eq(legalLists.workspaceId, ids.wsA1));
  await testDb
    .delete(extractedContent)
    .where(eq(extractedContent.entityId, ids.entityA1));
  await testDb.insert(extractedContent).values({
    charCount: 17,
    ciphertext: Buffer.from("extracted text a1"),
    entityId: ids.entityA1,
    iv: Buffer.alloc(12, 0xa1),
    language: "en",
    organizationId: ids.orgA,
    sourceEntityVersionId: ids.entityVersionA1,
    sourceFieldId: ids.fileFieldA1,
    sourceFileId: ids.fileObjectA1,
    sourceSha256Hex: EXTRACTABLE_FILE.sha256Hex,
    workspaceId: ids.wsA1,
  });
  // The repair sweep only scans settled versions of active workspaces, and
  // only fields whose content it can extract without a PDF derivative.
  await testDb
    .update(workspaces)
    .set({ status: "active" })
    .where(eq(workspaces.id, ids.wsA1));
  await testDb
    .update(entityVersions)
    .set({ createdAt: past(SETTLED_BEFORE_MS) })
    .where(eq(entityVersions.id, ids.entityVersionA1));
  await testDb
    .update(fields)
    .set({
      content: { ...EXTRACTABLE_FILE, id: ids.fileObjectA1 },
    })
    .where(eq(fields.id, ids.fileFieldA1));
};

beforeEach(resetFixtureState);

const snapshotRuns = async () =>
  new Map([
    ...(
      await testDb
        .select()
        .from(documentProcessingRuns)
        .where(eq(documentProcessingRuns.organizationId, ids.orgA))
    ).map((run): [string, string] => [run.id, JSON.stringify(run)]),
    ...(
      await testDb
        .select()
        .from(documentNamingRuns)
        .where(eq(documentNamingRuns.organizationId, ids.orgA))
    ).map((run): [string, string] => [`naming:${run.id}`, JSON.stringify(run)]),
  ]);

const changedSince = (
  before: Map<string, string>,
  after: Map<string, string>,
) =>
  new Set(
    [...after.entries()]
      .filter(([id, row]) => before.get(id) !== row)
      .map(([id]) => id),
  );

const runPhase = async (name: string) => {
  const phase = phases.find((candidate) => candidate.name === name);
  if (!phase) {
    throw new Error(`unknown phase ${name}`);
  }
  return await phase.run();
};

type ObservedPair = {
  producedRows: number;
  takesProducedRows: boolean;
};

/**
 * Seed one phase's input, run it, then run another phase and see whether
 * it takes any row the first one wrote.
 */
const observePair = async ({
  consumer,
  producer,
  seed,
}: {
  consumer: string;
  producer: string;
  seed: () => Promise<unknown>;
}): Promise<ObservedPair> => {
  await resetFixtureState();
  await seed();
  const before = await snapshotRuns();
  await runPhase(producer);
  const afterProducer = await snapshotRuns();
  const producedRows = changedSince(before, afterProducer);
  await runPhase(consumer);
  const taken = changedSince(afterProducer, await snapshotRuns());
  return {
    producedRows: producedRows.size,
    takesProducedRows: [...taken].some((id) => producedRows.has(id)),
  };
};

test("the declared phase edges are the edges the phases actually produce", async () => {
  const observed = new Set<string>();
  const produced = new Set<string>();
  const phaseNames = phases.map(({ name }) => name);

  const pairs = FIXTURES.flatMap((fixture) =>
    phaseNames
      .filter((name) => name !== fixture.producer)
      .map((consumer) => ({ consumer, fixture })),
  );
  for (const { consumer, fixture } of pairs) {
    const pair = await observePair({
      consumer,
      producer: fixture.producer,
      seed: fixture.seed,
    });
    if (pair.producedRows > 0) {
      produced.add(fixture.producer);
    }
    if (pair.takesProducedRows) {
      observed.add(`${fixture.producer} -> ${consumer}`);
    }
  }

  // Every fixture has to make its phase write something, or the edges it
  // is meant to exercise would be trivially absent.
  expect([...produced].toSorted()).toEqual(phaseNames.toSorted());

  const declared = Object.entries(
    DOCUMENT_PROCESSING_RECONCILIATION_PHASE_FEEDS,
  ).flatMap(([phase, consumers]) =>
    consumers.map((consumer) => `${phase} -> ${consumer}`),
  );
  expect([...observed].toSorted()).toEqual(declared.toSorted());

  const order = phases.map(({ name }): string => name);
  for (const edge of observed) {
    const [producer, consumer] = edge.split(" -> ");
    expect(order.indexOf(consumer ?? "")).toBeGreaterThan(
      order.indexOf(producer ?? ""),
    );
  }
}, 120_000);

test("a Redis outage fails only the phase that needs Redis", async () => {
  await resetFixtureState();
  // Work for two phases that never touch Redis: one retryable failure and
  // one expired lease.
  await insertRun({
    attemptCount: 1,
    errorCode: "processing_failed",
    nextAttemptAt: past(1000),
    status: "failed",
  });
  await insertRun({
    attemptCount: 1,
    claimedAt: past(STALE_LEASE_MS),
    claimedBy: "worker-gone",
    sourceSha256Hex: "e".repeat(64),
    status: "running",
  });
  const failedPhases: string[] = [];
  redisAvailable = false;

  const results = await runDocumentProcessingReconciliationPhases({
    onPhaseError: (_error, phase) => {
      failedPhases.push(phase);
    },
    phases,
  });

  // The repair sweep reads its cursor from Redis and can do nothing
  // without it; every other phase works from the database alone and has to
  // run regardless, which is what the tick would lose if the connection
  // were taken before the phases rather than by the phase that needs it.
  expect(failedPhases).toEqual(["repair"]);
  expect(results.repair).toEqual({ count: 0, hasMore: true });
  expect(results.retry.count).toBe(1);
  expect(results["stale-lease"].count).toBeGreaterThan(0);
}, 120_000);

test.each(["structure-census", "description-census"])(
  "%s reports the runs it inserted as work left behind until its dispatch hands them over",
  async (producer) => {
    const fixture = FIXTURES.find(
      (candidate) => candidate.producer === producer,
    );
    if (!fixture) {
      throw new Error(`no fixture for ${producer}`);
    }
    await resetFixtureState();
    await fixture.seed();
    // The census inserts a queued run that is not in the job queue yet: a
    // worker whose idle check read this tick as drained would exit first.
    expect(await runPhase(producer)).toEqual({ count: 1, hasMore: true });
    // The next tick's dispatch hands that run over and finds nothing new.
    expect(await runPhase(producer)).toEqual({ count: 1, hasMore: false });
  },
);
