import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { documentProcessingRuns } from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DOCUMENT_PROCESSING_MAX_ATTEMPTS } from "@/api/lib/document-processing-retry";
import { processDocumentDescriptionRun } from "@/api/lib/document-understanding/description-processing";
import { DOCUMENT_DESCRIPTION_VERSION } from "@/api/lib/document-understanding/layers";
import {
  COMPUTER_BUSY_CODE,
  DESCRIPTION_FAILURE_HOLD_MS,
  type DescriptionRunRequest,
  descriptionRunsUnderWay,
  releaseNextDescriptionRun,
  requestDocumentDescriptionRuns,
} from "@/api/lib/document-understanding/request-description";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const SHA = "b".repeat(64);
const FAILED_AT = new Date(Date.UTC(2026, 5, 1, 12));

const requestOf = (tenant: "A" | "B", requestedBy?: TestIds["userA1"]) =>
  tenant === "A"
    ? ({
        entityId: ids.entityA1,
        entityVersionId: ids.entityVersionA1,
        fieldId: ids.fileFieldA1,
        organizationId: ids.orgA,
        requestedBy: requestedBy ?? ids.userA1,
        sourceFileId: ids.fileObjectA1,
        sourceSha256Hex: SHA,
        workspaceId: ids.wsA1,
      } satisfies DescriptionRunRequest)
    : ({
        entityId: ids.entityB1,
        entityVersionId: ids.entityVersionB1,
        fieldId: ids.fileFieldB1,
        organizationId: ids.orgB,
        requestedBy: requestedBy ?? ids.userB1,
        sourceFileId: ids.fileObjectB1,
        sourceSha256Hex: SHA,
        workspaceId: ids.wsB1,
      } satisfies DescriptionRunRequest);

const request = async (requests: readonly DescriptionRunRequest[], now: Date) =>
  await testDb.transaction(
    async (tx) =>
      await requestDocumentDescriptionRuns({
        requests,
        tx: testTransaction(tx),
        now,
      }),
  );

const storedRun = async (runId: SafeId<"documentProcessingRun">) =>
  (
    await testDb
      .select()
      .from(documentProcessingRuns)
      .where(eq(documentProcessingRuns.id, runId))
  ).at(0);

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
}, 60_000);

beforeEach(async () => {
  await testDb
    .delete(documentProcessingRuns)
    .where(
      inArray(documentProcessingRuns.entityVersionId, [
        ids.entityVersionA1,
        ids.entityVersionB1,
      ]),
    );
});

afterAll(releaseTestDb);

describe("requesting a description", () => {
  test("holds a run whose retries ran out, then queues it again for the member who asks", async () => {
    const [runId] = (await request([requestOf("A")], FAILED_AT)).runIds;
    if (runId === undefined) {
      throw new Error("The first request inserts a run");
    }
    await testDb
      .update(documentProcessingRuns)
      .set({
        status: "failed",
        attemptCount: DOCUMENT_PROCESSING_MAX_ATTEMPTS,
        errorAt: FAILED_AT,
        errorCode: "description_failed",
        errorMessage: "The model answered no JSON",
        finishedAt: FAILED_AT,
        nextAttemptAt: null,
      })
      .where(eq(documentProcessingRuns.id, runId));

    // Within the hold, asking again waits for nothing and keeps the failure.
    const justBefore = new Date(
      FAILED_AT.getTime() + DESCRIPTION_FAILURE_HOLD_MS - 1,
    );
    expect(await request([requestOf("A", ids.userA2)], justBefore)).toEqual({
      runIds: [],
      queuedRunIds: [],
    });
    expect(await storedRun(runId)).toEqual(
      expect.objectContaining({
        status: "failed",
        attemptCount: DOCUMENT_PROCESSING_MAX_ATTEMPTS,
        errorAt: FAILED_AT,
        errorCode: "description_failed",
        finishedAt: FAILED_AT,
        requestedBy: ids.userA1,
      }),
    );

    // Once the hold has passed, the run is queued again with a fresh budget.
    const after = new Date(FAILED_AT.getTime() + DESCRIPTION_FAILURE_HOLD_MS);
    expect(await request([requestOf("A", ids.userA2)], after)).toEqual({
      runIds: [runId],
      queuedRunIds: [runId],
    });
    expect(await storedRun(runId)).toEqual(
      expect.objectContaining({
        status: "queued",
        attemptCount: 0,
        errorAt: null,
        errorCode: null,
        finishedAt: null,
        nextAttemptAt: after,
        requestedBy: ids.userA2,
      }),
    );
  });

  test("waits on a failed run with a retry scheduled without resetting its budget", async () => {
    const [runId] = (await request([requestOf("A")], FAILED_AT)).runIds;
    if (runId === undefined) {
      throw new Error("The first request inserts a run");
    }
    const retryAt = new Date(FAILED_AT.getTime() + 60_000);
    await testDb
      .update(documentProcessingRuns)
      .set({
        status: "failed",
        attemptCount: 2,
        errorAt: FAILED_AT,
        errorCode: "description_failed",
        errorMessage: "The model timed out",
        finishedAt: null,
        nextAttemptAt: retryAt,
      })
      .where(eq(documentProcessingRuns.id, runId));

    expect(await request([requestOf("A")], FAILED_AT)).toEqual({
      runIds: [runId],
      queuedRunIds: [],
    });
    expect(await storedRun(runId)).toEqual(
      expect.objectContaining({
        status: "failed",
        attemptCount: 2,
        nextAttemptAt: retryAt,
      }),
    );
  });

  test("finds and queues again each organization's own run in one request", async () => {
    const first = await request([requestOf("A"), requestOf("B")], FAILED_AT);
    expect(first.runIds).toHaveLength(2);
    expect(first.queuedRunIds.toSorted()).toEqual(first.runIds.toSorted());
    await testDb
      .update(documentProcessingRuns)
      .set({ status: "cancelled", finishedAt: FAILED_AT, requestedBy: null })
      .where(inArray(documentProcessingRuns.id, first.runIds));

    const again = await request(
      [requestOf("A", ids.userA2), requestOf("B")],
      FAILED_AT,
    );
    expect(again.runIds.toSorted()).toEqual(first.runIds.toSorted());
    expect(again.queuedRunIds.toSorted()).toEqual(first.runIds.toSorted());
    const stored = await testDb
      .select({
        organizationId: documentProcessingRuns.organizationId,
        requestedBy: documentProcessingRuns.requestedBy,
        status: documentProcessingRuns.status,
      })
      .from(documentProcessingRuns)
      .where(inArray(documentProcessingRuns.id, first.runIds));
    const byOrganization = new Map(
      stored.map((run) => [
        run.organizationId,
        { requestedBy: run.requestedBy, status: run.status },
      ]),
    );
    expect(byOrganization.get(ids.orgA)).toEqual({
      requestedBy: ids.userA2,
      status: "queued",
    });
    expect(byOrganization.get(ids.orgB)).toEqual({
      requestedBy: ids.userB1,
      status: "queued",
    });
  });
});

describe("a member's description that waits for their computer", () => {
  const NOW = new Date(Date.UTC(2026, 5, 2, 12));
  const LATER = new Date(NOW.getTime() + 60_000);

  const insertedRun = async (requested: DescriptionRunRequest) => {
    const [runId] = (await request([requested], NOW)).queuedRunIds;
    if (runId === undefined) {
      throw new Error("The request queues a run");
    }
    return runId;
  };
  const setRun = async (
    runId: SafeId<"documentProcessingRun">,
    set: Partial<typeof documentProcessingRuns.$inferInsert>,
  ) => {
    await testDb
      .update(documentProcessingRuns)
      .set(set)
      .where(eq(documentProcessingRuns.id, runId));
  };
  const release = async (requestedBy: string | null) =>
    await releaseNextDescriptionRun({
      database: asTestRaw<RootDatabase>(testDb),
      now: NOW,
      organizationId: ids.orgA,
      requestedBy,
    });

  test("is handed over once, to the member whose computer has a place", async () => {
    const runId = await insertedRun(requestOf("A"));
    await setRun(runId, {
      errorCode: COMPUTER_BUSY_CODE,
      nextAttemptAt: LATER,
    });
    expect(await release(null)).toBeNull();
    expect(await release(ids.userA2)).toBeNull();
    expect(await release(ids.userA1)).toBe(runId);
    expect((await storedRun(runId))?.nextAttemptAt).toEqual(NOW);
    expect(await release(ids.userA1)).toBeNull();
  });

  test("the newest request goes first, and an older one still comes due at its own time", async () => {
    const waiting = { errorCode: COMPUTER_BUSY_CODE, nextAttemptAt: LATER };
    const older = await insertedRun(requestOf("A"));
    await setRun(older, {
      ...waiting,
      createdAt: new Date(NOW.getTime() - 120_000),
    });
    const newer = createSafeId<"documentProcessingRun">();
    await testDb.insert(documentProcessingRuns).values({
      ...requestOf("A"),
      ...waiting,
      id: newer,
      kind: "description",
      processorVersion: DOCUMENT_DESCRIPTION_VERSION + 1,
      requestSource: "manual",
      createdAt: NOW,
    });
    expect(await release(ids.userA1)).toBe(newer);
    expect((await storedRun(older))?.nextAttemptAt).toEqual(LATER);
    expect(await release(ids.userA1)).toBe(older);
    expect(await release(ids.userA1)).toBeNull();
  });

  test("one that waits for something else is not handed over", async () => {
    const runId = await insertedRun(requestOf("A"));
    await setRun(runId, { errorCode: "text_pending", nextAttemptAt: LATER });
    expect(await release(ids.userA1)).toBeNull();
  });

  test("a queued run no member asked for becomes the asking member's, and another member's stays theirs", async () => {
    const runId = await insertedRun(requestOf("A"));
    await setRun(runId, { requestedBy: null });
    expect((await request([requestOf("A")], NOW)).runIds).toEqual([runId]);
    expect((await storedRun(runId))?.requestedBy).toBe(ids.userA1);
    await request([requestOf("A", ids.userA2)], NOW);
    expect((await storedRun(runId))?.requestedBy).toBe(ids.userA1);
  });

  test("a run is under way only while it may still answer in time", async () => {
    const runId = await insertedRun(requestOf("A"));
    const underWay = async () =>
      await testDb.transaction(
        async (tx) =>
          await descriptionRunsUnderWay({
            runIds: [runId],
            tx: testTransaction(tx),
            now: NOW,
            withinMs: 20_000,
            workspaceId: ids.wsA1,
          }),
      );
    expect(await underWay()).toBe(true);
    for (const [set, expected] of [
      [{ status: "queued", nextAttemptAt: LATER }, false],
      [{ status: "queued", nextAttemptAt: null }, true],
      [{ status: "running", nextAttemptAt: null }, true],
      [{ status: "failed", nextAttemptAt: LATER }, false],
      [{ status: "failed", nextAttemptAt: NOW }, true],
      [{ status: "failed", nextAttemptAt: null, finishedAt: NOW }, false],
      [{ status: "cancelled", nextAttemptAt: null, finishedAt: NOW }, false],
      [{ status: "succeeded", nextAttemptAt: null, finishedAt: NOW }, false],
    ] as const) {
      await setRun(runId, set);
      expect({ set, underWay: await underWay() }).toEqual({
        set,
        underWay: expected,
      });
    }
  });

  test("settling a description hands the next one over; one that waits itself hands over none", async () => {
    const waiting = await insertedRun(requestOf("A"));
    await setRun(waiting, {
      errorCode: COMPUTER_BUSY_CODE,
      nextAttemptAt: new Date(Date.UTC(2099, 0, 1)),
    });
    const [settling] = await testDb
      .insert(documentProcessingRuns)
      .values({
        ...requestOf("A"),
        id: createSafeId<"documentProcessingRun">(),
        kind: "description",
        processorVersion: DOCUMENT_DESCRIPTION_VERSION + 1,
        requestSource: "manual",
      })
      .returning({ id: documentProcessingRuns.id });
    if (settling === undefined) {
      throw new Error("The second run is inserted");
    }
    const handed: string[] = [];
    const settle = async (type: "computer_busy" | "ai_unavailable") => {
      await setRun(settling.id, { status: "queued", nextAttemptAt: null });
      await processDocumentDescriptionRun({
        database: asTestRaw<RootDatabase>(testDb),
        runId: settling.id,
        executeDescription: async () =>
          await Promise.resolve(Result.ok({ type })),
        enqueueRun: async (runId) => {
          handed.push(runId);
          await Promise.resolve();
        },
      });
    };
    await settle("computer_busy");
    expect(handed).toEqual([]);
    expect(await storedRun(settling.id)).toMatchObject({
      status: "queued",
      attemptCount: 0,
      errorCode: COMPUTER_BUSY_CODE,
    });
    await setRun(settling.id, { errorCode: null });
    await settle("ai_unavailable");
    expect(handed).toEqual([waiting]);
  });
});
