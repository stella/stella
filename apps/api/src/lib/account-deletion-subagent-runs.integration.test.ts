import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray, TransactionRollbackError } from "drizzle-orm";

import {
  chatSubagentRuns,
  chatThreads,
  legalHolds,
  workspaces,
} from "@/api/db/schema";
import {
  deleteChatThreadsAndFileLinks,
  deleteUserFiles,
} from "@/api/lib/account-deletion-steps";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { retainedMatterIdsForAccount } from "@/api/lib/workspaces/legal-holds/holds";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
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

/** A matter only subagent runs touch: nothing else of the member reads it. */
const heldMatterId = createSafeId<"workspace">();

const placeHold = async (tx: TestDatabaseTransaction) => {
  await tx.insert(workspaces).values({
    id: heldMatterId,
    organizationId: ids.orgA,
    name: "Held matter",
    reference: "HELD-1",
  });
  await tx.insert(legalHolds).values({
    id: createSafeId<"legalHold">(),
    organizationId: ids.orgA,
    scopeType: "matter",
    workspaceId: heldMatterId,
    placedBy: ids.userAdmin,
    reason: "Preserve matter evidence",
  });
};

type DeletionOutcome = {
  seeded: SafeId<"chatSubagentRun">[];
  remaining: SafeId<"chatSubagentRun">[];
  retainedWorkspaceIds: SafeId<"workspace">[];
  keptThreads: SafeId<"chatThread">[];
};

/**
 * Deletes the member's chat content as account deletion does, the retained
 * matters read by the hold owner, in a transaction it rolls back.
 */
const deleteMemberChats = async ({
  hold,
  runs,
}: {
  hold: "none" | "placed";
  runs: (fixture: TestIds) => readonly SeededRun[];
}): Promise<DeletionOutcome> => {
  const outcome: DeletionOutcome = {
    seeded: [],
    remaining: [],
    retainedWorkspaceIds: [],
    keptThreads: [],
  };
  const threads = [
    ids.chatThreadWorkspaceA1,
    ids.chatThreadGlobalA1,
    ids.chatThreadWorkspaceA1UserA2,
  ];
  try {
    await testDb.transaction(async (tx) => {
      if (hold === "placed") {
        await placeHold(tx);
      }
      const seeded = runs(ids);
      outcome.seeded = await seedRuns(tx, seeded);
      const selectRemaining = async () =>
        (
          await tx
            .select({ id: chatSubagentRuns.id })
            .from(chatSubagentRuns)
            .where(inArray(chatSubagentRuns.id, outcome.seeded))
        ).map(({ id }) => id);
      // The fixture must reach the fault: every seeded run exists first.
      expect(await selectRemaining()).toHaveLength(seeded.length);

      const account = {
        tx: testTransaction(tx),
        organizationIds: [ids.orgA],
        userId: ids.userA1,
      };
      await openAccountDeletion(account);
      const erased = { tx: account.tx, currentUserId: account.userId };
      // Account deletion removes the files a thread holds before the thread.
      await deleteUserFiles({ ...erased, s3KeysToDelete: [] });
      await deleteChatThreadsAndFileLinks(erased);

      const retained = await retainedMatterIdsForAccount(account);
      outcome.retainedWorkspaceIds =
        retained.type === "read"
          ? retained.workspaceIds
          : panic("The deletion holds every fence");
      outcome.remaining = (await selectRemaining()).toSorted();
      outcome.keptThreads = (
        await tx
          .select({ id: chatThreads.id })
          .from(chatThreads)
          .where(inArray(chatThreads.id, threads))
      )
        .map(({ id }) => id)
        .toSorted();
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
    const { seeded, remaining, keptThreads, retainedWorkspaceIds } =
      await deleteMemberChats({
        hold: "none",
        runs: (fixture) => [
          {
            userId: fixture.userA1,
            threadId: fixture.chatThreadWorkspaceA1,
            workspaceId: fixture.wsA1,
            reads: { type: "attributed", workspaceIds: [fixture.wsA1] },
          },
          {
            userId: fixture.userA1,
            threadId: fixture.chatThreadWorkspaceA1UserA2,
            workspaceId: fixture.wsA1,
            reads: { type: "unattributable" },
          },
          {
            userId: fixture.userA2,
            threadId: fixture.chatThreadWorkspaceA1UserA2,
            workspaceId: fixture.wsA1,
            reads: { type: "attributed", workspaceIds: [fixture.wsA1] },
          },
        ],
      });

    expect(retainedWorkspaceIds).toEqual([]);
    expect(remaining).toEqual(seeded.slice(2));
    expect(keptThreads).toEqual([ids.chatThreadWorkspaceA1UserA2]);
  });

  test("keeps every run a hold reaches, and the member's own thread holding one", async () => {
    const { seeded, remaining, keptThreads, retainedWorkspaceIds } =
      await deleteMemberChats({
        hold: "placed",
        runs: (fixture) => [
          // Unheld, in a thread nothing held is in: deleted with it.
          {
            userId: fixture.userA1,
            threadId: fixture.chatThreadGlobalA1,
            workspaceId: fixture.wsA1,
            reads: { type: "attributed", workspaceIds: [fixture.wsA1] },
          },
          // Held, in another member's thread: read the held matter.
          {
            userId: fixture.userA1,
            threadId: fixture.chatThreadWorkspaceA1UserA2,
            workspaceId: fixture.wsA1,
            reads: {
              type: "attributed",
              workspaceIds: [fixture.wsA1, heldMatterId],
            },
          },
          // Held there too: ran in the held matter.
          {
            userId: fixture.userA1,
            threadId: fixture.chatThreadWorkspaceA1UserA2,
            workspaceId: heldMatterId,
            reads: { type: "attributed", workspaceIds: [] },
          },
          // Held in the member's own otherwise unheld thread: reads not
          // recorded, so it may have read the held matter.
          {
            userId: fixture.userA1,
            threadId: fixture.chatThreadWorkspaceA1,
            workspaceId: fixture.wsA1,
            reads: { type: "unattributable" },
          },
          // Held by its thread: the member's own thread holds a held run.
          {
            userId: fixture.userA1,
            threadId: fixture.chatThreadWorkspaceA1,
            workspaceId: fixture.wsA1,
            reads: { type: "attributed", workspaceIds: [fixture.wsA1] },
          },
        ],
      });

    expect(remaining).toEqual(seeded.slice(1).toSorted());
    expect(keptThreads).toEqual(
      [ids.chatThreadWorkspaceA1, ids.chatThreadWorkspaceA1UserA2].toSorted(),
    );
    // Only subagent runs touch the held matter; the erasure report names it.
    expect(retainedWorkspaceIds).toEqual([heldMatterId]);
  });
});
