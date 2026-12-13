import { Result, TaggedError } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { extractionRuns, fields } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  executePendingCellRecoveryRetry,
  type PendingCellRecoveryStartParams,
} from "@/api/lib/workflow-queue";
import {
  errorPendingCell,
  type OrphanCellsDatabase,
  type PendingCellRow,
  selectPendingCellPage,
} from "@/api/lib/workflow/orphan-cells";
import { reconcilePendingCells } from "@/api/lib/workflow/orphan-recovery";
import {
  NO_CELL_CLAIM,
  pendingCellClaim,
} from "@/api/tests/helpers/cell-claim";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
  type TestIds,
} from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

class SimulatedCrashError extends TaggedError("SimulatedCrashError")<{
  message: string;
  checkpoint: string;
}> {}

type ClaimRetryOptions = {
  cell: PendingCellRow;
  nextRunId: string;
  nextDeadline: Date;
};

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

const resetFields = async () => {
  await testDb
    .update(fields)
    .set({
      content: { type: "text", value: "clean", version: 1 },
      ...NO_CELL_CLAIM,
      aiSettlement: null,
    })
    .where(
      inArray(fields.id, [
        ids.fieldA1,
        ids.fileFieldA1,
        ids.fieldA2,
        ids.fieldB1,
      ]),
    );
};

beforeEach(async () => {
  await resetFields();
});

const readField = async (fieldId: typeof ids.fieldA1) => {
  const [row] = await testDb
    .select({
      content: fields.content,
      ownerRunId: fields.ownerRunId,
      attempt: fields.attempt,
      deadlineAt: fields.deadlineAt,
      aiSettlement: fields.aiSettlement,
    })
    .from(fields)
    .where(eq(fields.id, fieldId));
  return row;
};

const dbHandle = (): OrphanCellsDatabase =>
  asTestRaw<OrphanCellsDatabase>({
    select: (...args: Parameters<typeof testDb.select>) =>
      testDb.select(...args),
    selectDistinct: (...args: Parameters<typeof testDb.selectDistinct>) =>
      testDb.selectDistinct(...args),
    update: (...args: Parameters<typeof testDb.update>) =>
      testDb.update(...args),
  });

const claimRetryInDb = async ({
  cell,
  nextRunId,
  nextDeadline,
}: ClaimRetryOptions) => {
  await testDb
    .update(fields)
    .set({
      ownerRunId: nextRunId,
      attempt: 1,
      deadlineAt: nextDeadline,
    })
    .where(sql`${fields.id} = ${cell.id}`);
};

const expectCrashCheckpoint = (
  result: Result<void, unknown>,
  checkpoint: string,
) => {
  expect(Result.isError(result)).toBe(true);
  if (!Result.isError(result)) {
    return;
  }
  expect(result.error).toBeInstanceOf(SimulatedCrashError);
  if (result.error instanceof SimulatedCrashError) {
    expect(result.error.checkpoint).toBe(checkpoint);
  }
};

describe("workflow orphan recovery crash consistency (Postgres)", () => {
  const baseNow = new Date("2026-12-12T12:00:00.000Z");
  const expiredAt = new Date(baseNow.getTime() - 10_000);
  const futureAt = new Date(baseNow.getTime() + 60_000);

  test("crash right after page selection before retry leaves cell recoverable on restart", async () => {
    await testDb
      .update(fields)
      .set({
        content: { type: "pending", version: 1 },
        ...pendingCellClaim("dead-run-1", 0),
        deadlineAt: expiredAt,
      })
      .where(eq(fields.id, ids.fieldA1));

    const crashed = await Result.tryPromise({
      try: async () => {
        await reconcilePendingCells({
          now: baseNow,
          pageSize: 10,
          selectPage: async (cursor, limit) => {
            const page = await selectPendingCellPage(dbHandle(), cursor, limit);
            if (page.length > 0) {
              await Promise.reject(
                new SimulatedCrashError({
                  message: "crashed after selectPage",
                  checkpoint: "afterSelectPage",
                }),
              );
            }
            return page;
          },
          currentRunId: async () => await Promise.resolve(null),
          retry: async () => {
            await Promise.resolve();
          },
          error: async () => {
            await Promise.resolve();
          },
        });
      },
      catch: (cause) => cause,
    });
    expectCrashCheckpoint(crashed, "afterSelectPage");

    // Cell is still untouched in Postgres after the crash.
    const afterCrash = await readField(ids.fieldA1);
    expect(afterCrash?.content).toEqual({ type: "pending", version: 1 });
    expect(afterCrash?.ownerRunId).toBe("dead-run-1");
    expect(afterCrash?.attempt).toBe(0);

    // Restarted reconciler retries the cell cleanly to attempt 1.
    const retried: string[] = [];
    await reconcilePendingCells({
      now: baseNow,
      pageSize: 10,
      selectPage: async (cursor, limit) =>
        await selectPendingCellPage(dbHandle(), cursor, limit),
      currentRunId: async () => await Promise.resolve("retry-run-2"),
      retry: async (cell) => {
        retried.push(cell.id);
        await claimRetryInDb({
          cell,
          nextRunId: "retry-run-2",
          nextDeadline: futureAt,
        });
      },
      error: async (cell) => {
        await errorPendingCell(dbHandle(), cell);
      },
    });
    expect(retried).toEqual([ids.fieldA1]);

    const afterRetry = await readField(ids.fieldA1);
    expect(afterRetry?.ownerRunId).toBe("retry-run-2");
    expect(afterRetry?.attempt).toBe(1);

    // Second pass while retry-run-2 is live and before deadline is a strict no-op.
    const secondPassActions: string[] = [];
    await reconcilePendingCells({
      now: baseNow,
      pageSize: 10,
      selectPage: async (cursor, limit) =>
        await selectPendingCellPage(dbHandle(), cursor, limit),
      currentRunId: async () => await Promise.resolve("retry-run-2"),
      retry: async (cell) => {
        secondPassActions.push(`retry:${cell.id}`);
        await Promise.resolve();
      },
      error: async (cell) => {
        secondPassActions.push(`error:${cell.id}`);
        await Promise.resolve();
      },
    });
    expect(secondPassActions).toEqual([]);
  });

  test("crash after attempt-1 claim followed by second run death settles cell to error idempotently", async () => {
    await testDb
      .update(fields)
      .set({
        content: { type: "pending", version: 1 },
        ...pendingCellClaim("dead-run-1", 0),
        deadlineAt: expiredAt,
      })
      .where(eq(fields.id, ids.fieldA1));

    // Reconciler claims attempt 1 in Postgres, then crashes before returning.
    const crashed = await Result.tryPromise({
      try: async () => {
        await reconcilePendingCells({
          now: baseNow,
          pageSize: 10,
          selectPage: async (cursor, limit) =>
            await selectPendingCellPage(dbHandle(), cursor, limit),
          currentRunId: async () => await Promise.resolve(null),
          retry: async (cell) => {
            await claimRetryInDb({
              cell,
              nextRunId: "retry-run-2",
              nextDeadline: futureAt,
            });
            await Promise.reject(
              new SimulatedCrashError({
                message: "crashed after attempt-1 DB write",
                checkpoint: "afterRetryClaim",
              }),
            );
          },
          error: async () => {
            await Promise.resolve();
          },
        });
      },
      catch: (cause) => cause,
    });
    expectCrashCheckpoint(crashed, "afterRetryClaim");

    const afterCrash = await readField(ids.fieldA1);
    expect(afterCrash?.ownerRunId).toBe("retry-run-2");
    expect(afterCrash?.attempt).toBe(1);

    // After the retry run also dies past its deadline, recovery settles to error (never retries infinitely).
    const afterRetryDeadline = new Date(futureAt.getTime() + 5000);
    const errored: string[] = [];
    await reconcilePendingCells({
      now: afterRetryDeadline,
      pageSize: 10,
      selectPage: async (cursor, limit) =>
        await selectPendingCellPage(dbHandle(), cursor, limit),
      currentRunId: async () => await Promise.resolve(null),
      retry: async () => {
        await Promise.reject(
          new SimulatedCrashError({
            message: "attempt 1 must not be retried again",
            checkpoint: "unexpectedRetry",
          }),
        );
      },
      error: async (cell) => {
        const updated = await errorPendingCell(dbHandle(), cell);
        if (updated) {
          errored.push(cell.id);
        }
      },
    });
    expect(errored).toEqual([ids.fieldA1]);

    const settled = await readField(ids.fieldA1);
    expect(settled?.content).toEqual({ type: "error", version: 1 });
    expect(settled?.ownerRunId).toBeNull();
    expect(settled?.attempt).toBeNull();
    expect(settled?.deadlineAt).toBeNull();
    expect(settled?.aiSettlement).not.toBeNull();

    // Repeat recovery pass is a strict no-op (no retries, no errors, aiSettlement unchanged).
    const repeatActions: string[] = [];
    await reconcilePendingCells({
      now: afterRetryDeadline,
      pageSize: 10,
      selectPage: async (cursor, limit) =>
        await selectPendingCellPage(dbHandle(), cursor, limit),
      currentRunId: async () => await Promise.resolve(null),
      retry: async (cell) => {
        repeatActions.push(`retry:${cell.id}`);
        await Promise.resolve();
      },
      error: async (cell) => {
        repeatActions.push(`error:${cell.id}`);
        await errorPendingCell(dbHandle(), cell);
      },
    });
    expect(repeatActions).toEqual([]);
    const afterRepeat = await readField(ids.fieldA1);
    expect(afterRepeat?.aiSettlement).toEqual(settled?.aiSettlement);
  });

  test("refreshes workspace currentRunId across pages so a live retry row sorting after the cursor is never errored", async () => {
    const [firstA, secondA] = [ids.fieldA1, ids.fileFieldA1].toSorted();
    if (firstA === undefined || secondA === undefined) {
      return;
    }

    await testDb
      .update(fields)
      .set({
        content: { type: "pending", version: 1 },
        ...pendingCellClaim("dead-run-1", 0),
        deadlineAt: expiredAt,
      })
      .where(eq(fields.id, firstA));

    let workspaceARunId: string | null = null;
    const retried: string[] = [];
    const errored: string[] = [];

    await reconcilePendingCells({
      now: baseNow,
      pageSize: 1,
      selectPage: async (cursor, limit) =>
        await selectPendingCellPage(dbHandle(), cursor, limit),
      currentRunId: async () => await Promise.resolve(workspaceARunId),
      retry: async (cell) => {
        retried.push(cell.id);
        // Simulate a worker claiming the retry under a new run in a replacement row sorting after cursor.
        workspaceARunId = "live-retry-run-2";
        await testDb
          .update(fields)
          .set({
            content: { type: "pending", version: 1 },
            ...pendingCellClaim("live-retry-run-2", 1),
            deadlineAt: futureAt,
          })
          .where(eq(fields.id, secondA));
      },
      error: async (cell) => {
        errored.push(cell.id);
        await errorPendingCell(dbHandle(), cell);
      },
    });

    expect(retried).toEqual([firstA]);
    expect(errored).toEqual([]);

    const replacementRow = await readField(secondA);
    expect(replacementRow?.content).toEqual({ type: "pending", version: 1 });
    expect(replacementRow?.ownerRunId).toBe("live-retry-run-2");
    expect(replacementRow?.attempt).toBe(1);
  });

  test("advances keyset cursor past a live pending row across workspaces, crashes mid-batch, and converges on restart", async () => {
    const ordered = [
      { id: ids.fieldA1, workspaceId: ids.wsA1 },
      { id: ids.fieldA2, workspaceId: ids.wsA2 },
      { id: ids.fieldB1, workspaceId: ids.wsB1 },
    ].toSorted((left, right) => (left.id < right.id ? -1 : 1));
    const [first, second, third] = ordered;
    if (first === undefined || second === undefined || third === undefined) {
      return;
    }

    const liveRunByWorkspace = new Map<string, string | null>([
      [ids.wsA1, "live-run-A1"],
      [ids.wsA2, "live-run-A2"],
      [ids.wsB1, "live-run-B1"],
    ]);
    const firstLiveOwner =
      liveRunByWorkspace.get(first.workspaceId) ?? "live-run-A1";

    // First row is actively owned and must stay pending, forcing cursor advancement on every pass.
    await testDb
      .update(fields)
      .set({
        content: { type: "pending", version: 1 },
        ...pendingCellClaim(firstLiveOwner, 0),
        deadlineAt: futureAt,
      })
      .where(eq(fields.id, first.id));

    // Second and third rows are orphaned attempt-1 cells across workspaces.
    await testDb
      .update(fields)
      .set({
        content: { type: "pending", version: 1 },
        ...pendingCellClaim("dead-run-batch", 1),
        deadlineAt: expiredAt,
      })
      .where(inArray(fields.id, [second.id, third.id]));

    const pass1Cursors: (string | null)[] = [];
    const pass1Settled: string[] = [];
    const crashed = await Result.tryPromise({
      try: async () => {
        await reconcilePendingCells({
          now: baseNow,
          pageSize: 1,
          selectPage: async (cursor, limit) => {
            pass1Cursors.push(cursor);
            return await selectPendingCellPage(dbHandle(), cursor, limit);
          },
          currentRunId: async (workspaceId) =>
            await Promise.resolve(liveRunByWorkspace.get(workspaceId) ?? null),
          retry: async () => {
            await Promise.reject(
              new SimulatedCrashError({
                message: "unexpected retry on live or attempt-1 cells",
                checkpoint: "unexpectedRetry",
              }),
            );
          },
          error: async (cell) => {
            const updated = await errorPendingCell(dbHandle(), cell);
            if (updated) {
              pass1Settled.push(cell.id);
            }
            await Promise.reject(
              new SimulatedCrashError({
                message: "crashed after settling second page",
                checkpoint: "midBatch",
              }),
            );
          },
        });
      },
      catch: (cause) => cause,
    });
    expectCrashCheckpoint(crashed, "midBatch");
    expect(pass1Cursors).toEqual([null, first.id]);
    expect(pass1Settled).toEqual([second.id]);

    // Restarted reconciler skips the live first row, advances past it, and settles only the third row.
    const pass2Cursors: (string | null)[] = [];
    const pass2Settled: string[] = [];
    await reconcilePendingCells({
      now: baseNow,
      pageSize: 1,
      selectPage: async (cursor, limit) => {
        pass2Cursors.push(cursor);
        return await selectPendingCellPage(dbHandle(), cursor, limit);
      },
      currentRunId: async (workspaceId) =>
        await Promise.resolve(liveRunByWorkspace.get(workspaceId) ?? null),
      retry: async () => {
        await Promise.reject(
          new SimulatedCrashError({
            message: "unexpected retry on restart",
            checkpoint: "unexpectedRetry",
          }),
        );
      },
      error: async (cell) => {
        const updated = await errorPendingCell(dbHandle(), cell);
        if (updated) {
          pass2Settled.push(cell.id);
        }
      },
    });
    expect(pass2Cursors).toEqual([null, first.id, third.id]);
    expect(pass2Settled).toEqual([third.id]);

    const firstRow = await readField(first.id);
    expect(firstRow?.content).toEqual({ type: "pending", version: 1 });
    expect(firstRow?.ownerRunId).toBe(firstLiveOwner);

    const secondRow = await readField(second.id);
    expect(secondRow?.content).toEqual({ type: "error", version: 1 });
    expect(secondRow?.ownerRunId).toBeNull();

    const thirdRow = await readField(third.id);
    expect(thirdRow?.content).toEqual({ type: "error", version: 1 });
    expect(thirdRow?.ownerRunId).toBeNull();
  });

  test("stale recovery snapshot never overwrites a filled, reclaimed, or attempt-advanced cell", async () => {
    // 1. Concurrently filled by a live worker.
    await testDb
      .update(fields)
      .set({
        content: { type: "pending", version: 1 },
        ...pendingCellClaim("slow-live-run", 1),
        deadlineAt: expiredAt,
      })
      .where(eq(fields.id, ids.fieldA1));

    const [filledSnapshot] = await selectPendingCellPage(dbHandle(), null, 10);
    expect(filledSnapshot?.id).toBe(ids.fieldA1);
    if (filledSnapshot === undefined) {
      return;
    }

    await testDb
      .update(fields)
      .set({
        content: { type: "text", value: "computed-answer", version: 1 },
        ...NO_CELL_CLAIM,
      })
      .where(eq(fields.id, ids.fieldA1));

    expect(await errorPendingCell(dbHandle(), filledSnapshot)).toBe(false);
    expect((await readField(ids.fieldA1))?.content).toEqual({
      type: "text",
      value: "computed-answer",
      version: 1,
    });

    // 2. Still pending, but reclaimed by a different ownerRunId.
    await testDb
      .update(fields)
      .set({
        content: { type: "pending", version: 1 },
        ...pendingCellClaim("stale-owner-1", 0),
        deadlineAt: expiredAt,
      })
      .where(eq(fields.id, ids.fieldA1));

    const [reclaimedSnapshot] = await selectPendingCellPage(
      dbHandle(),
      null,
      10,
    );
    if (reclaimedSnapshot === undefined) {
      return;
    }

    await testDb
      .update(fields)
      .set({
        ...pendingCellClaim("fresh-owner-2", 0),
        deadlineAt: futureAt,
      })
      .where(eq(fields.id, ids.fieldA1));

    expect(await errorPendingCell(dbHandle(), reclaimedSnapshot)).toBe(false);
    const afterReclaim = await readField(ids.fieldA1);
    expect(afterReclaim?.content).toEqual({ type: "pending", version: 1 });
    expect(afterReclaim?.ownerRunId).toBe("fresh-owner-2");

    // 3. Still pending with the same ownerRunId, but attempt advanced from 0 to 1.
    const [sameOwnerSnapshot] = await selectPendingCellPage(
      dbHandle(),
      null,
      10,
    );
    if (sameOwnerSnapshot === undefined) {
      return;
    }

    await testDb
      .update(fields)
      .set({
        ...pendingCellClaim("fresh-owner-2", 1),
        deadlineAt: futureAt,
      })
      .where(eq(fields.id, ids.fieldA1));

    expect(await errorPendingCell(dbHandle(), sameOwnerSnapshot)).toBe(false);
    const afterAttemptAdvance = await readField(ids.fieldA1);
    expect(afterAttemptAdvance?.content).toEqual({
      type: "pending",
      version: 1,
    });
    expect(afterAttemptAdvance?.ownerRunId).toBe("fresh-owner-2");
    expect(afterAttemptAdvance?.attempt).toBe(1);
  });

  test("production retry boundary retains original extractionRuns requester across mid-start crash and recovery", async () => {
    const deadRunId = createSafeId<"extractionRun">();
    await testDb.insert(extractionRuns).values({
      id: deadRunId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      requestedBy: ids.userA1,
      scope: "workspace",
    });
    await testDb
      .update(fields)
      .set({
        content: { type: "pending", version: 1 },
        ...pendingCellClaim(deadRunId, 0),
        deadlineAt: expiredAt,
      })
      .where(eq(fields.id, ids.fieldA1));

    const startedParams: PendingCellRecoveryStartParams[] = [];
    const crashed = await Result.tryPromise({
      try: async () => {
        await reconcilePendingCells({
          now: baseNow,
          pageSize: 10,
          selectPage: async (cursor, limit) =>
            await selectPendingCellPage(dbHandle(), cursor, limit),
          currentRunId: async () => await Promise.resolve(null),
          retry: async (cell, attempt, delayMs) => {
            await executePendingCellRecoveryRetry({
              cell,
              attempt,
              delayMs,
              database: dbHandle(),
              sleepFn: async () => {
                await Promise.resolve();
              },
              startRetry: async (params) => {
                startedParams.push(params);
                return await Promise.reject(
                  new SimulatedCrashError({
                    message: "crashed inside startWorkflow during retry",
                    checkpoint: "startWorkflowCrash",
                  }),
                );
              },
            });
          },
          error: async (cell) => {
            await errorPendingCell(dbHandle(), cell);
          },
        });
      },
      catch: (cause) => cause,
    });
    expectCrashCheckpoint(crashed, "startWorkflowCrash");
    expect(startedParams).toEqual([
      {
        workspaceId: ids.wsA1,
        organizationId: ids.orgA,
        userId: ids.userA1,
        entityId: ids.entityA1,
        propertyId: ids.propertyA1,
        attempt: 1,
      },
    ]);

    // Original claim stays intact in Postgres after mid-start crash.
    const afterCrash = await readField(ids.fieldA1);
    expect(afterCrash?.content).toEqual({ type: "pending", version: 1 });
    expect(afterCrash?.ownerRunId).toBe(deadRunId);
    expect(afterCrash?.attempt).toBe(0);

    // On restart, startRetry succeeds and claims attempt 1 under a new run.
    const nextRunId = createSafeId<"extractionRun">();
    await reconcilePendingCells({
      now: baseNow,
      pageSize: 10,
      selectPage: async (cursor, limit) =>
        await selectPendingCellPage(dbHandle(), cursor, limit),
      currentRunId: async () => await Promise.resolve(null),
      retry: async (cell, attempt, delayMs) => {
        await executePendingCellRecoveryRetry({
          cell,
          attempt,
          delayMs,
          database: dbHandle(),
          sleepFn: async () => {
            await Promise.resolve();
          },
          startRetry: async () => {
            await claimRetryInDb({
              cell,
              nextRunId,
              nextDeadline: futureAt,
            });
            return { status: "started" };
          },
        });
      },
      error: async (cell) => {
        await errorPendingCell(dbHandle(), cell);
      },
    });

    const afterRecovery = await readField(ids.fieldA1);
    expect(afterRecovery?.content).toEqual({ type: "pending", version: 1 });
    expect(afterRecovery?.ownerRunId).toBe(nextRunId);
    expect(afterRecovery?.attempt).toBe(1);
  });

  test("production retry boundary settles cell to error when startRetry returns failed", async () => {
    const deadRunId = createSafeId<"extractionRun">();
    await testDb.insert(extractionRuns).values({
      id: deadRunId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      requestedBy: ids.userA1,
      scope: "workspace",
    });
    await testDb
      .update(fields)
      .set({
        content: { type: "pending", version: 1 },
        ...pendingCellClaim(deadRunId, 0),
        deadlineAt: expiredAt,
      })
      .where(eq(fields.id, ids.fieldA1));

    await reconcilePendingCells({
      now: baseNow,
      pageSize: 10,
      selectPage: async (cursor, limit) =>
        await selectPendingCellPage(dbHandle(), cursor, limit),
      currentRunId: async () => await Promise.resolve(null),
      retry: async (cell, attempt, delayMs) => {
        await executePendingCellRecoveryRetry({
          cell,
          attempt,
          delayMs,
          database: dbHandle(),
          sleepFn: async () => {
            await Promise.resolve();
          },
          startRetry: async () => await Promise.resolve({ status: "failed" }),
        });
      },
      error: async (cell) => {
        await errorPendingCell(dbHandle(), cell);
      },
    });

    const settled = await readField(ids.fieldA1);
    expect(settled?.content).toEqual({ type: "error", version: 1 });
    expect(settled?.ownerRunId).toBeNull();
    expect(settled?.attempt).toBeNull();
    expect(settled?.aiSettlement).toMatchObject({
      type: "failed",
      runId: deadRunId,
    });
  });

  test("legacy unowned pending cell settles to error without invoking startRetry or borrowing another member's run", async () => {
    await testDb.insert(extractionRuns).values({
      id: createSafeId<"extractionRun">(),
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      requestedBy: ids.userA2,
      scope: "workspace",
    });
    await testDb
      .update(fields)
      .set({
        content: { type: "pending", version: 1 },
        ...NO_CELL_CLAIM,
      })
      .where(eq(fields.id, ids.fieldA1));

    let startRetryCalls = 0;
    await reconcilePendingCells({
      now: baseNow,
      pageSize: 10,
      selectPage: async (cursor, limit) =>
        await selectPendingCellPage(dbHandle(), cursor, limit),
      currentRunId: async () => await Promise.resolve(null),
      retry: async (cell, attempt, delayMs) => {
        await executePendingCellRecoveryRetry({
          cell,
          attempt,
          delayMs,
          database: dbHandle(),
          sleepFn: async () => {
            await Promise.resolve();
          },
          startRetry: async () => {
            startRetryCalls += 1;
            return await Promise.resolve({ status: "started" });
          },
        });
      },
      error: async (cell) => {
        await errorPendingCell(dbHandle(), cell);
      },
    });

    expect(startRetryCalls).toBe(0);
    const settled = await readField(ids.fieldA1);
    expect(settled?.content).toEqual({ type: "error", version: 1 });
    expect(settled?.ownerRunId).toBeNull();
    expect(settled?.attempt).toBeNull();
    expect(settled?.aiSettlement).toMatchObject({
      type: "failed",
      runId: null,
    });
  });
});
