import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { databaseRelations } from "@/api/db/database-relations";
import type { rootDb } from "@/api/db/root";
import { documentProcessingRuns } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createDocumentProcessingReconciliationPhases,
  createRepairPassMemo,
  NATIVE_CONTENT_SEARCH_BOUND_MS,
  refreshDocumentProcessingClaim,
} from "@/api/lib/document-processing-queue";
import type { DocumentProcessingReconciliationDependencies } from "@/api/lib/document-processing-queue";
import { assignedSourceRun } from "@/api/lib/document-understanding/assigned-source";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { createDispatchNativeExtractionTask } from "@/api/lib/scheduler/tasks/document-processing-native-extraction";
import { createDispatchDocumentOcrTask } from "@/api/lib/scheduler/tasks/document-processing-ocr";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const OCR_VISIBILITY_DELAY_MS = 5 * 60 * 1000;
const ids = createTestIds();
const runIds = {
  nativeFirst: toSafeId<"documentProcessingRun">(Bun.randomUUIDv7()),
  nativeRetry: toSafeId<"documentProcessingRun">(Bun.randomUUIDv7()),
  ocrFirst: toSafeId<"documentProcessingRun">(Bun.randomUUIDv7()),
  ocrRetry: toSafeId<"documentProcessingRun">(Bun.randomUUIDv7()),
};

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle<typeof databaseRelations>>;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client, relations: databaseRelations });
  await setupRlsTestData(asTestRaw<TestDatabase>(db), ids);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.delete(documentProcessingRuns).where(sql`true`);
  const due = new Date(Date.now() - 60_000);
  await db.insert(documentProcessingRuns).values(
    Object.entries(runIds).map(([label, id], index) => {
      const native = label.startsWith("native");
      const retry = label.endsWith("Retry");
      return {
        entityId: ids.entityA1,
        entityVersionId: ids.entityVersionA1,
        fieldId: ids.fileFieldA1,
        id,
        kind: native ? ("native-extraction" as const) : ("ocr" as const),
        nextAttemptAt: retry ? due : null,
        organizationId: ids.orgA,
        processorVersion: index + 1,
        requestedBy: null,
        requestSource: "upload" as const,
        sourceFileId: ids.fileObjectA1,
        sourceSha256Hex: "a".repeat(64),
        workspaceId: ids.wsA1,
      };
    }),
  );
});

const recordedIds = () => {
  const enqueued: SafeId<"documentProcessingRun">[] = [];
  return {
    enqueued,
    enqueue: async (runId: SafeId<"documentProcessingRun">) => {
      enqueued.push(runId);
    },
  };
};

const reconciliationDependencies = (
  enqueueDocumentProcessingRun: DocumentProcessingReconciliationDependencies["enqueueDocumentProcessingRun"],
) =>
  ({
    broadcastWorkspaceResourceUpdated: () => undefined,
    database: asTestRaw<typeof rootDb>(db),
    enqueueDocumentDeadlineScout: async () => undefined,
    enqueueDocumentProcessingRun,
    indexEntity: async () => undefined,
    now: () => Date.now(),
    readRepairScanCursor: async () => null,
    readyRepairCursor: async () => undefined,
    repairPassMemo: createRepairPassMemo(),
    writeRepairScanCursor: async () => true,
  }) satisfies DocumentProcessingReconciliationDependencies;

const schedulerContext = (): SchedulerTaskContext =>
  asTestRaw<SchedulerTaskContext>({
    db: asTestRaw<typeof rootDb>(db),
    dueAt: DueSlot.of({ nextRunAt: new Date() }),
    logger: { info: () => undefined },
    scheduleContinuation: () => undefined,
    signal: new AbortController().signal,
  });

const readDeliveryTimes = async () =>
  await db
    .select({
      id: documentProcessingRuns.id,
      at: documentProcessingRuns.nextDeliveryAt,
    })
    .from(documentProcessingRuns)
    .orderBy(asc(documentProcessingRuns.id));

test("reconciliation dispatches only scheduled retries", async () => {
  const recording = recordedIds();
  const delivery = createDocumentProcessingReconciliationPhases(
    reconciliationDependencies(recording.enqueue),
  ).find(({ name }) => name === "delivery");
  if (!delivery) {
    throw new TypeError("Expected the reconciliation delivery phase");
  }

  await delivery.run();

  expect(recording.enqueued.toSorted()).toEqual(
    [runIds.nativeRetry, runIds.ocrRetry].toSorted(),
  );
});

test("reconciliation leaves future retries queued until their due time", async () => {
  const nextAttemptAt = new Date(Date.now() + 60_000);
  await db
    .update(documentProcessingRuns)
    .set({ nextAttemptAt, nextDeliveryAt: null })
    .where(eq(documentProcessingRuns.id, runIds.nativeRetry));
  const recording = recordedIds();
  const delivery = createDocumentProcessingReconciliationPhases(
    reconciliationDependencies(recording.enqueue),
  ).find(({ name }) => name === "delivery");
  if (!delivery) {
    throw new TypeError("Expected the reconciliation delivery phase");
  }

  await delivery.run();

  expect(recording.enqueued).toEqual([runIds.ocrRetry]);
  const future = (await readDeliveryTimes()).find(
    ({ id }) => id === runIds.nativeRetry,
  );
  expect(future?.at).toBeNull();
});

test("the OCR scheduler dispatches only OCR runs", async () => {
  const recording = recordedIds();
  const before = Date.now();
  await createDispatchDocumentOcrTask(recording.enqueue)(schedulerContext());

  expect(recording.enqueued.toSorted()).toEqual(
    [runIds.ocrFirst, runIds.ocrRetry].toSorted(),
  );
  const ocr = (await readDeliveryTimes()).find(
    ({ id }) => id === runIds.ocrFirst,
  );
  expect(ocr?.at?.getTime()).toBeGreaterThanOrEqual(
    before + OCR_VISIBILITY_DELAY_MS,
  );
});

test("the native scheduler dispatches only native runs", async () => {
  const recording = recordedIds();
  const before = Date.now();
  await createDispatchNativeExtractionTask(
    recording.enqueue,
    async () =>
      await Promise.resolve({ attempted: 0, failed: 0, moreQueued: false }),
  )(schedulerContext());

  expect(recording.enqueued.toSorted()).toEqual(
    [runIds.nativeFirst, runIds.nativeRetry].toSorted(),
  );
  const native = (await readDeliveryTimes()).find(
    ({ id }) => id === runIds.nativeFirst,
  );
  expect(native?.at?.getTime()).toBeGreaterThanOrEqual(
    before + NATIVE_CONTENT_SEARCH_BOUND_MS,
  );
  expect(native?.at?.getTime()).toBeLessThan(before + OCR_VISIBILITY_DELAY_MS);
});

test("a reader follows only its launch generation through discovery and the running claim", async () => {
  const database = asTestRaw<typeof rootDb>(db);
  const runId = runIds.nativeFirst;
  const generation = Bun.randomUUIDv7();
  const replacement = Bun.randomUUIDv7();
  const claimToken = "reader-fixture";
  await db.execute(sql`CREATE SCHEMA extraction_dispatch`);
  try {
    await db.execute(
      sql`CREATE TABLE extraction_dispatch.leases (run_id uuid PRIMARY KEY, lease_id uuid NOT NULL)`,
    );
    await db.execute(
      sql`INSERT INTO extraction_dispatch.leases VALUES (${runId}, ${generation})`,
    );
    expect(await assignedSourceRun(database, generation)).toEqual({ runId });
    expect(await assignedSourceRun(database, replacement)).toBeUndefined();
    await db
      .update(documentProcessingRuns)
      .set({
        status: "running",
        claimedAt: new Date(0),
        claimedBy: claimToken,
        attemptCount: 1,
      })
      .where(eq(documentProcessingRuns.id, runId));
    expect(await assignedSourceRun(database, generation)).toBeUndefined();
    const claim = { database, runId, claimToken, generation };
    const controller = new AbortController();
    await refreshDocumentProcessingClaim(claim, controller);
    expect(controller.signal.aborted).toBe(false);
    const readClaim = async () =>
      await db
        .select({ stamp: documentProcessingRuns.claimedAt })
        .from(documentProcessingRuns)
        .where(eq(documentProcessingRuns.id, runId));
    const refreshed = await readClaim();
    expect(refreshed.at(0)?.stamp?.getTime()).toBeGreaterThan(0);
    const previous = new AbortController();
    await refreshDocumentProcessingClaim(
      { ...claim, claimToken: "earlier-attempt" },
      previous,
    );
    expect(previous.signal.aborted).toBe(true);
    expect(await readClaim()).toEqual(refreshed);
    await db.execute(
      sql`UPDATE extraction_dispatch.leases SET lease_id=${replacement} WHERE run_id=${runId}`,
    );
    await refreshDocumentProcessingClaim(claim, controller);
    expect(controller.signal.aborted).toBe(true);
    expect(await readClaim()).toEqual(refreshed);
  } finally {
    await db.execute(sql`DROP SCHEMA extraction_dispatch CASCADE`);
  }
});
