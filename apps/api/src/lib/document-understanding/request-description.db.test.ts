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
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { DOCUMENT_PROCESSING_MAX_ATTEMPTS } from "@/api/lib/document-processing-retry";
import {
  DESCRIPTION_FAILURE_HOLD_MS,
  type DescriptionRunRequest,
  requestDocumentDescriptionRuns,
} from "@/api/lib/document-understanding/request-description";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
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
        tx: asTestRaw<Transaction>(tx),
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
    expect(await storedRun(runId)).toMatchObject({
      status: "failed",
      attemptCount: DOCUMENT_PROCESSING_MAX_ATTEMPTS,
      errorAt: FAILED_AT,
      errorCode: "description_failed",
      finishedAt: FAILED_AT,
      requestedBy: ids.userA1,
    });

    // Once the hold has passed, the run is queued again with a fresh budget.
    const after = new Date(FAILED_AT.getTime() + DESCRIPTION_FAILURE_HOLD_MS);
    expect(await request([requestOf("A", ids.userA2)], after)).toEqual({
      runIds: [runId],
      queuedRunIds: [runId],
    });
    expect(await storedRun(runId)).toMatchObject({
      status: "queued",
      attemptCount: 0,
      errorAt: null,
      errorCode: null,
      finishedAt: null,
      nextAttemptAt: after,
      requestedBy: ids.userA2,
    });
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
    expect(await storedRun(runId)).toMatchObject({
      status: "failed",
      attemptCount: 2,
      nextAttemptAt: retryAt,
    });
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
