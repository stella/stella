import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray, TransactionRollbackError } from "drizzle-orm";

import { chatSubagentRuns, chatThreads } from "@/api/db/schema";
import {
  deleteChatThreadsAndFileLinks,
  deleteUserFiles,
} from "@/api/lib/account-deletion-steps";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  await releaseRlsFixture();
});

type SeededRun = {
  userId: SafeId<"user">;
  threadId: SafeId<"chatThread">;
  workspaceId: SafeId<"workspace">;
  reads:
    | { type: "attributed"; workspaceIds: SafeId<"workspace">[] }
    | { type: "unattributable" };
};

const seedRuns = async (
  tx: TestDatabaseTransaction,
  runs: readonly SeededRun[],
): Promise<SafeId<"chatSubagentRun">[]> => {
  const rows = runs.map(({ userId, threadId, workspaceId, reads }) => ({
    documentScope: "all" as const,
    effort: "standard" as const,
    id: createSafeId<"chatSubagentRun">(),
    leaseToken: createSafeId<"chatSubagentRunLease">(),
    organizationId: ids.orgA,
    readAttribution: reads.type,
    readWorkspaceIds: reads.type === "attributed" ? reads.workspaceIds : [],
    status: "completed" as const,
    threadId,
    transcript: [],
    userId,
    workspaceId,
  }));
  await tx.insert(chatSubagentRuns).values(rows);
  return rows.map(({ id }) => id);
};

/** Runs the step in a transaction it rolls back, returning what is left. */
const remainingAfterDeletion = async ({
  retainedWorkspaceIds,
  runs,
}: {
  retainedWorkspaceIds: SafeId<"workspace">[];
  runs: readonly SeededRun[];
}) => {
  const outcome: {
    seeded: SafeId<"chatSubagentRun">[];
    remaining: SafeId<"chatSubagentRun">[];
    sharedThreadKept: boolean;
  } = { seeded: [], remaining: [], sharedThreadKept: false };
  try {
    await testDb.transaction(async (tx) => {
      outcome.seeded = await seedRuns(tx, runs);
      const selectRemaining = async () =>
        (
          await tx
            .select({ id: chatSubagentRuns.id })
            .from(chatSubagentRuns)
            .where(inArray(chatSubagentRuns.id, outcome.seeded))
        ).map(({ id }) => id);
      // The fixture must reach the fault: every seeded run exists first.
      expect(await selectRemaining()).toHaveLength(runs.length);

      // Account deletion removes the files a thread holds before the thread.
      await deleteUserFiles({
        tx: testTransaction(tx),
        currentUserId: ids.userA1,
        retainedWorkspaceIds,
        s3KeysToDelete: [],
      });
      await deleteChatThreadsAndFileLinks({
        tx: testTransaction(tx),
        currentUserId: ids.userA1,
        retainedWorkspaceIds,
      });

      outcome.remaining = await selectRemaining();
      outcome.sharedThreadKept =
        (
          await tx
            .select({ id: chatThreads.id })
            .from(chatThreads)
            .where(inArray(chatThreads.id, [ids.chatThreadWorkspaceA1UserA2]))
        ).length === 1;
      tx.rollback();
    });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) {
      throw error;
    }
  }
  return outcome;
};

describe("account deletion subagent runs", () => {
  test("removes the member's runs, in a thread another member owns too, and keeps the others'", async () => {
    const { seeded, remaining, sharedThreadKept } =
      await remainingAfterDeletion({
        retainedWorkspaceIds: [],
        runs: [
          {
            userId: ids.userA1,
            threadId: ids.chatThreadWorkspaceA1,
            workspaceId: ids.wsA1,
            reads: { type: "attributed", workspaceIds: [ids.wsA1] },
          },
          {
            userId: ids.userA1,
            threadId: ids.chatThreadWorkspaceA1UserA2,
            workspaceId: ids.wsA1,
            reads: { type: "unattributable" },
          },
          {
            userId: ids.userA2,
            threadId: ids.chatThreadWorkspaceA1UserA2,
            workspaceId: ids.wsA1,
            reads: { type: "attributed", workspaceIds: [ids.wsA1] },
          },
        ],
      });

    expect(sharedThreadKept).toBe(true);
    expect(remaining).toEqual(seeded.slice(2));
  });

  test("keeps a run that holds anything of a held matter", async () => {
    const { seeded, remaining } = await remainingAfterDeletion({
      retainedWorkspaceIds: [ids.wsA2],
      runs: [
        // Erasable: an unheld thread and matter, every read recorded.
        {
          userId: ids.userA1,
          threadId: ids.chatThreadWorkspaceA1UserA2,
          workspaceId: ids.wsA1,
          reads: { type: "attributed", workspaceIds: [ids.wsA1] },
        },
        // Read the held matter.
        {
          userId: ids.userA1,
          threadId: ids.chatThreadWorkspaceA1UserA2,
          workspaceId: ids.wsA1,
          reads: { type: "attributed", workspaceIds: [ids.wsA1, ids.wsA2] },
        },
        // May have read it: its reads were not recorded.
        {
          userId: ids.userA1,
          threadId: ids.chatThreadWorkspaceA1UserA2,
          workspaceId: ids.wsA1,
          reads: { type: "unattributable" },
        },
        // Ran in the held matter's thread.
        {
          userId: ids.userA1,
          threadId: ids.chatThreadWorkspaceA2,
          workspaceId: ids.wsA2,
          reads: { type: "attributed", workspaceIds: [] },
        },
      ],
    });

    expect(remaining.toSorted()).toEqual(seeded.slice(1).toSorted());
  });
});
