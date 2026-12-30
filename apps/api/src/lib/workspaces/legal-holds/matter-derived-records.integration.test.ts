import { panic, Result } from "better-result";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { sha256Hex } from "@stll/sha256/node";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  aiMemories,
  auditLogs,
  chatMessages,
  chatSubagentRuns,
  chatThreadCompactions,
  chatThreads,
  docxSuggestions,
  entities,
  legalHolds,
  matterDeletionRemainders,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { deleteEntitiesHandler } from "@/api/handlers/entities/delete";
import bulkMutateMemories from "@/api/handlers/memories/bulk";
import deleteMemory from "@/api/handlers/memories/delete";
import updateMemory from "@/api/handlers/memories/update";
import {
  deleteChatThreadsAndFileLinks,
  deletePersonalAiMemories,
} from "@/api/lib/account-deletion-steps";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { resolveHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { logger } from "@/api/lib/observability/logger";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { finishMatterDeletions } from "@/api/lib/scheduler/tasks/matter-deletion-finish";
import { curateAiMemories } from "@/api/lib/scheduler/tasks/memory-curator";
import type {
  SchedulerTask,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { executeAuthorizedWorkspaceDeletion } from "@/api/lib/workspace-deletion";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import {
  MATTER_DERIVED_RECORDS,
  matterDerivedRecordHeld,
  requireNoHold,
} from "@/api/lib/workspaces/legal-holds/holds";
import type {
  HoldTarget,
  MatterDerivedRecordKind,
} from "@/api/lib/workspaces/legal-holds/holds";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { readAs } from "@/api/tests/helpers/organization-reader";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each case drives whole matter deletions across the schema.
setDefaultTimeout(60_000);

const clock = createTestClock({
  start: Date.parse("2026-12-18T12:00:00.000Z"),
});
/** After every row the database stamps with its own clock. */
const SWEEP_DUE_AT = new Date("2100-01-01T00:00:00.000Z");

const state = createTestState({ file: import.meta.path, config: env });

let testDb: TestDatabase;
let organizationId: SafeId<"organization">;
let userId: SafeId<"user">;

state.beforeAll(async () => {
  testDb = await getTestDb();
  organizationId = mintAuthProviderId<"organization">();
  userId = mintAuthProviderId<"user">();
  await testDb.insert(user).values({
    id: userId,
    name: "Marta Nováková",
    email: `${userId}@example.test`,
    emailVerified: true,
    createdAt: new Date(clock.now()),
    updatedAt: new Date(clock.now()),
  });
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Retained records",
    slug: `retained-records-${organizationId}`,
    createdAt: new Date(clock.now()),
  });
  await recordNewOrganizationAccessState(testDb, {
    organizationId,
    now: new Date(clock.now()),
  });
  await testDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "member",
    createdAt: new Date(clock.now()),
  });
});

beforeEach(async () => {
  state.setConfig("FEATURE_AI_MEMORY", true);
  // A run takes every listed matter: each test starts from an empty list.
  await testDb.delete(matterDeletionRemainders);
});

afterAll(async () => {
  await releaseTestDb();
});

const seedMatter = async () => {
  const id = createSafeId<"workspace">();
  await testDb.insert(workspaces).values({
    id,
    organizationId,
    name: "Supply dispute",
    reference: id,
    status: "active",
  });
  await testDb.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId: id,
    userId,
  });
  return id;
};

type SeededItem = Pick<typeof entities.$inferInsert, "kind" | "listItemType">;

const DOCUMENT = { kind: "document" } as const satisfies SeededItem;
/** A list item, which only members with that feature read. */
const LIST_FACT = {
  kind: "task",
  listItemType: "fact",
} as const satisfies SeededItem;

const seedDocument = async (
  workspaceId: SafeId<"workspace">,
  item: SeededItem = DOCUMENT,
) => {
  const id = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id,
    workspaceId,
    ...item,
    name: "Supply agreement",
  });
  return id;
};

const HOLD_SCOPES = ["matter", "entity"] as const;

/** A hold on the matter, or on one document in it. */
const placeHold = async (
  workspaceId: SafeId<"workspace">,
  scope: (typeof HOLD_SCOPES)[number] = "matter",
) => {
  const id = createSafeId<"legalHold">();
  await testDb.insert(legalHolds).values({
    id,
    organizationId,
    scopeType: scope,
    workspaceId: scope === "matter" ? workspaceId : null,
    entityId: scope === "entity" ? await seedDocument(workspaceId) : null,
    placedBy: userId,
    reason: "Preserve the supply dispute record",
  });
  return id;
};

const releaseHold = async (id: SafeId<"legalHold">) => {
  await testDb
    .update(legalHolds)
    .set({
      releasedAt: new Date(clock.now()),
      releasedBy: userId,
      releaseReason: "Dispute settled",
    })
    .where(eq(legalHolds.id, id));
};

const seedThread = async (workspaceId: SafeId<"workspace"> | null) => {
  const id = createSafeId<"chatThread">();
  await testDb.insert(chatThreads).values({
    id,
    organizationId,
    title: "Delivery terms",
    userId,
    workspaceId,
  });
  return id;
};

type RecordSeed = {
  /** The matter the record belongs to. */
  inMatter: SafeId<"workspace">;
  /** Another matter its content draws on. */
  drawsOn: SafeId<"workspace">;
};

const seedMemory = async ({ inMatter, drawsOn }: RecordSeed) => {
  const id = createSafeId<"aiMemory">();
  await testDb.insert(aiMemories).values({
    id,
    organizationId,
    scope: "workspace",
    workspaceId: inMatter,
    kind: "fact",
    content: "Delivery is due within ten days",
    source: "extracted",
    status: "active",
    dedupKey: sha256Hex(id),
    sourceDataWorkspaceIds: [drawsOn],
    createdBy: userId,
  });
  return id;
};

const seedCompaction = async (
  threadId: SafeId<"chatThread">,
  drawsOn: SafeId<"workspace">,
) => {
  const messageId = createSafeId<"chatMessage">();
  await testDb.insert(chatMessages).values({
    id: messageId,
    content: toPersistedChatMessageContentV3({
      data: [{ content: "When is the delivery due?", type: "text" }],
    }),
    role: "user",
    threadId,
    userId,
    workspaceId: null,
  });
  const id = createSafeId<"chatThreadCompaction">();
  await testDb.insert(chatThreadCompactions).values({
    id,
    threadId,
    status: "active",
    firstKeptMessageId: messageId,
    firstSummarizedMessageId: messageId,
    lastSummarizedMessageId: messageId,
    memoryExtractionDataWorkspaceIds: [drawsOn],
    preservedTokens: 1,
    promptVersion: 1,
    summary: {
      blocked: [],
      constraints: [],
      criticalContext: [],
      done: [],
      goal: "Delivery terms",
      inProgress: [],
      keyDecisions: [],
      modifiedFiles: [],
      nextSteps: [],
      readFiles: [],
      version: 1,
    },
    summaryMarkdown: "Delivery terms",
    summarizedMessageCount: 1,
    totalSummarizedMessageCount: 1,
    totalTokens: 1,
  });
  return id;
};

const seedSuggestion = async ({
  entityId,
  inMatter,
  drawsOn,
}: RecordSeed & { entityId: SafeId<"entity"> }) => {
  const id = createSafeId<"docxSuggestion">();
  await testDb.insert(docxSuggestions).values({
    id,
    workspaceId: inMatter,
    entityId,
    sourceDataWorkspaceIds: [drawsOn],
    opPayload: {},
    severity: "medium",
    area: "Delivery",
  });
  return id;
};

const seedRun = async ({ inMatter, drawsOn }: RecordSeed) => {
  const id = createSafeId<"chatSubagentRun">();
  await testDb.insert(chatSubagentRuns).values({
    id,
    documentScope: "all",
    effort: "standard",
    leaseToken: createSafeId<"chatSubagentRunLease">(),
    organizationId,
    readWorkspaceIds: [drawsOn],
    status: "completed",
    threadId: await seedThread(null),
    transcript: [],
    userId,
    workspaceId: inMatter,
  });
  return id;
};

/** The member's own request scope over `accessible`. */
const memberDb = (accessible: SafeId<"workspace">[]) =>
  asTestRaw<SafeDb>(createSafeDb(testDb, accessible, organizationId, userId));

type RecordKind = {
  table: PgTable;
  id: PgColumn;
  seed: (options: RecordSeed) => Promise<string>;
};

/** Total over the kinds a matter's deletion removes: a new one needs a seed. */
const RECORD_KINDS = {
  aiMemories: { table: aiMemories, id: aiMemories.id, seed: seedMemory },
  chatSubagentRuns: {
    table: chatSubagentRuns,
    id: chatSubagentRuns.id,
    seed: seedRun,
  },
  chatThreadCompactions: {
    table: chatThreadCompactions,
    id: chatThreadCompactions.id,
    seed: async ({ inMatter, drawsOn }) =>
      await seedCompaction(await seedThread(inMatter), drawsOn),
  },
  docxSuggestions: {
    table: docxSuggestions,
    id: docxSuggestions.id,
    seed: async (options) =>
      await seedSuggestion({
        ...options,
        entityId: await seedDocument(options.inMatter),
      }),
  },
} as const satisfies Record<MatterDerivedRecordKind, RecordKind>;

const exists = async ({ table, id }: RecordKind, recordId: string) =>
  (await testDb.$count(table, eq(id, recordId))) === 1;

const matterExists = async (workspaceId: SafeId<"workspace">) =>
  (await testDb.$count(workspaces, eq(workspaces.id, workspaceId))) === 1;

const isRemainder = async (workspaceId: SafeId<"workspace">) =>
  (await testDb.$count(
    matterDeletionRemainders,
    eq(matterDeletionRemainders.workspaceId, workspaceId),
  )) === 1;

const deleteMatter = async (workspaceId: SafeId<"workspace">) =>
  await executeAuthorizedWorkspaceDeletion(
    {
      actorUserId: userId,
      organizationId,
      recordAuditEvent: async () => {},
      unpublishedText: { type: "ask", confirmed: undefined },
      workspaceId,
    },
    {
      database: {
        transaction: async (callback) =>
          await testDb.transaction(
            async (tx) => await callback(testTransaction(tx)),
          ),
      },
      enqueueCleanup: async () => {},
      flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
    },
  );

const expectDeleted = async (workspaceId: SafeId<"workspace">) => {
  const result = await deleteMatter(workspaceId);
  expect(Result.isError(result) ? result.error : null).toBeNull();
  expect(await matterExists(workspaceId)).toBe(false);
};

const runTask = async (
  task: SchedulerTask,
  taskLogger: SchedulerTaskContext["logger"] = logger,
) =>
  await task(
    asTestRaw<SchedulerTaskContext>({
      db: testDb,
      dueAt: DueSlot.of({ nextRunAt: SWEEP_DUE_AT }),
      logger: taskLogger,
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: () => undefined,
      signal: new AbortController().signal,
    }),
  );

const holdIdsBlocking = async (target: HoldTarget) =>
  await testDb.transaction(async (tx) => {
    const hold = await requireNoHold({
      tx: testTransaction(tx),
      organizationId,
      target,
    });
    return hold.isErr() ? hold.error.holds.map(({ id }) => id) : [];
  });

describe.each(Object.entries(RECORD_KINDS))(
  "%s that draw on a deleted matter",
  (_name, kind: RecordKind) => {
    test.each([...HOLD_SCOPES])(
      "stay while a %s hold on their own matter retains them, then go",
      async (scope) => {
        const heldMatterId = await seedMatter();
        const deletedMatterId = await seedMatter();
        const holdId = await placeHold(heldMatterId, scope);
        const recordId = await kind.seed({
          inMatter: heldMatterId,
          drawsOn: deletedMatterId,
        });

        await expectDeleted(deletedMatterId);
        expect(await exists(kind, recordId)).toBe(true);
        expect(await isRemainder(deletedMatterId)).toBe(true);

        await runTask(finishMatterDeletions);
        expect(await exists(kind, recordId)).toBe(true);
        expect(await isRemainder(deletedMatterId)).toBe(true);

        await releaseHold(holdId);
        await runTask(finishMatterDeletions);
        expect(await exists(kind, recordId)).toBe(false);
        expect(await isRemainder(deletedMatterId)).toBe(false);
        expect(await matterExists(heldMatterId)).toBe(true);
        expect(
          await testDb
            .select({ action: auditLogs.action, metadata: auditLogs.metadata })
            .from(auditLogs)
            .where(eq(auditLogs.resourceId, deletedMatterId)),
        ).toEqual([
          {
            action: "delete",
            metadata: expect.objectContaining({
              reason: "legal_hold_released",
              deletedRecords: 1,
            }),
          },
        ]);
      },
    );

    test("go with it when no hold retains them", async () => {
      const otherMatterId = await seedMatter();
      const deletedMatterId = await seedMatter();
      // A hold elsewhere in the organization retains nothing here.
      const holdId = await placeHold(await seedMatter());
      const recordId = await kind.seed({
        inMatter: otherMatterId,
        drawsOn: deletedMatterId,
      });
      expect(await exists(kind, recordId)).toBe(true);

      await expectDeleted(deletedMatterId);
      expect(await exists(kind, recordId)).toBe(false);
      expect(await isRemainder(deletedMatterId)).toBe(false);
      await releaseHold(holdId);
    });

    test("refuse the deletion of their own matter while the one they draw on is held", async () => {
      const heldMatterId = await seedMatter();
      const matterId = await seedMatter();
      const holdId = await placeHold(heldMatterId);
      const recordId = await kind.seed({
        inMatter: matterId,
        drawsOn: heldMatterId,
      });

      const refused = await deleteMatter(matterId);
      const error = Result.isError(refused)
        ? refused.error
        : panic("Expected the deletion to be refused");
      expect(error).toBeInstanceOf(LegalHoldActiveError);
      expect(
        LegalHoldActiveError.is(error) ? error.holds.map(({ id }) => id) : null,
      ).toEqual([holdId]);
      expect(resolveHandlerError(error)).toMatchObject({
        status: 409,
        code: LEGAL_HOLD_ACTIVE,
      });
      expect(await matterExists(matterId)).toBe(true);
      expect(await exists(kind, recordId)).toBe(true);

      await releaseHold(holdId);
      await expectDeleted(matterId);
      expect(await exists(kind, recordId)).toBe(false);
    });
  },
);

test("a matter deleted with records two holds retain is finished by the last release", async () => {
  const deletedMatterId = await seedMatter();
  const firstMatterId = await seedMatter();
  const secondMatterId = await seedMatter();
  const firstHoldId = await placeHold(firstMatterId);
  const secondHoldId = await placeHold(secondMatterId);
  const first = await seedMemory({
    inMatter: firstMatterId,
    drawsOn: deletedMatterId,
  });
  const second = await seedMemory({
    inMatter: secondMatterId,
    drawsOn: deletedMatterId,
  });
  await expectDeleted(deletedMatterId);

  await releaseHold(firstHoldId);
  await runTask(finishMatterDeletions);
  expect(await exists(RECORD_KINDS.aiMemories, first)).toBe(false);
  expect(await exists(RECORD_KINDS.aiMemories, second)).toBe(true);
  expect(await isRemainder(deletedMatterId)).toBe(true);

  await releaseHold(secondHoldId);
  await runTask(finishMatterDeletions);
  expect(await exists(RECORD_KINDS.aiMemories, second)).toBe(false);
  expect(await isRemainder(deletedMatterId)).toBe(false);
});

/** Set how long ago the hold was released, on the database's own clock. */
const releaseHoldBefore = async (id: SafeId<"legalHold">, hours: number) => {
  await releaseHold(id);
  await testDb
    .update(legalHolds)
    .set({
      placedAt: sql`now() - interval '30 days'`,
      releasedAt: sql`now() - make_interval(mins => ${Math.round(hours * 60)}::int)`,
    })
    .where(eq(legalHolds.id, id));
};

test("what a released hold kept of a deleted matter stays for a day, for a hold placed again", async () => {
  const deletedMatterId = await seedMatter();
  const heldMatterId = await seedMatter();
  const holdId = await placeHold(heldMatterId);
  const memoryId = await seedMemory({
    inMatter: heldMatterId,
    drawsOn: deletedMatterId,
  });
  await expectDeleted(deletedMatterId);
  const sweep = async () => {
    await runTask(finishMatterDeletions);
    return {
      memory: await exists(RECORD_KINDS.aiMemories, memoryId),
      remainder: await isRemainder(deletedMatterId),
    };
  };
  const kept = { memory: true, remainder: true };

  await releaseHoldBefore(holdId, 23.9);
  expect(await sweep()).toEqual(kept);

  const againId = await placeHold(heldMatterId);
  await releaseHoldBefore(holdId, 24.1);
  expect(await sweep()).toEqual(kept);

  await releaseHoldBefore(againId, 23.9);
  expect(await sweep()).toEqual(kept);
  await releaseHoldBefore(againId, 24.1);
  expect(await sweep()).toEqual({ memory: false, remainder: false });
});

const REFUSED_SINCE = new Date("2020-01-01T00:00:00.000Z");

/** Run while the matters deleted at {@link REFUSED_SINCE} refuse the writes. */
const whileOldRemaindersRefuse = async (
  writes: "DELETE" | "UPDATE OR DELETE",
  run: () => Promise<void>,
) => {
  await testDb.execute(sql`
    CREATE FUNCTION refuse_remainder_write() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'remainder cannot be written'; END $$
  `);
  await testDb.execute(sql`
    CREATE TRIGGER refuse_remainder_write
    BEFORE ${sql.raw(writes)} ON matter_deletion_remainders
    FOR EACH ROW WHEN (OLD.deleted_at = '2020-01-01T00:00:00Z')
    EXECUTE FUNCTION refuse_remainder_write()
  `);
  try {
    await run();
  } finally {
    await testDb.execute(
      sql`DROP TRIGGER refuse_remainder_write ON matter_deletion_remainders`,
    );
    await testDb.execute(sql`DROP FUNCTION refuse_remainder_write()`);
  }
};

test("matters that fail to finish are reported and do not keep the others waiting", async () => {
  // More failing matters than one run takes, all due before the good one.
  const failingMatterIds = Array.from({ length: 60 }, () =>
    createSafeId<"workspace">(),
  );
  const matterId = createSafeId<"workspace">();
  await testDb.insert(matterDeletionRemainders).values([
    ...failingMatterIds.map((workspaceId) => ({
      workspaceId,
      organizationId,
      deletedAt: REFUSED_SINCE,
      checkedAt: REFUSED_SINCE,
    })),
    {
      workspaceId: matterId,
      organizationId,
      checkedAt: new Date("2021-01-01T00:00:00.000Z"),
    },
  ]);
  const remaining = async () =>
    await testDb.$count(
      matterDeletionRemainders,
      inArray(matterDeletionRemainders.workspaceId, failingMatterIds),
    );
  const runs: unknown[] = [];
  const run = async () =>
    await runTask(finishMatterDeletions, {
      ...logger,
      info: (_message, fields) => {
        runs.push(fields);
      },
    });
  await whileOldRemaindersRefuse("DELETE", async () => {
    await run();
    expect(await isRemainder(matterId)).toBe(true);
    await run();
    expect(await isRemainder(matterId)).toBe(false);
    expect(await remaining()).toBe(failingMatterIds.length);
    expect(runs).toEqual([
      {
        "matterDeletions.checked": 50,
        "matterDeletions.finished": 0,
        "matterDeletions.failed": 50,
      },
      {
        "matterDeletions.checked": 50,
        "matterDeletions.finished": 1,
        "matterDeletions.failed": 49,
      },
    ]);
  });
  await run();
  await run();
  expect(await remaining()).toBe(0);
});

test("a matter that can neither finish nor give up its place is reported, and the next one is finished", async () => {
  const stuckMatterId = createSafeId<"workspace">();
  const matterId = createSafeId<"workspace">();
  await testDb.insert(matterDeletionRemainders).values([
    {
      workspaceId: stuckMatterId,
      organizationId,
      deletedAt: REFUSED_SINCE,
      checkedAt: REFUSED_SINCE,
    },
    {
      workspaceId: matterId,
      organizationId,
      checkedAt: new Date("2021-01-01T00:00:00.000Z"),
    },
  ]);
  const reported = spyOn(logger, "error").mockImplementation(() => {});
  try {
    await whileOldRemaindersRefuse("UPDATE OR DELETE", async () => {
      await runTask(finishMatterDeletions);
    });
    expect(reported.mock.calls.map(([event]) => event)).toEqual([
      "legal_holds.matter_deletion_finish_failed",
      "legal_holds.matter_deletion_mark_failed",
    ]);
  } finally {
    reported.mockRestore();
  }
  expect(await isRemainder(stuckMatterId)).toBe(true);
  expect(await isRemainder(matterId)).toBe(false);

  await runTask(finishMatterDeletions);
  expect(await isRemainder(stuckMatterId)).toBe(false);
});

test("a retained compaction stops being the chat's working summary", async () => {
  const heldMatterId = await seedMatter();
  const deletedMatterId = await seedMatter();
  const holdId = await placeHold(heldMatterId);
  const threadId = await seedThread(heldMatterId);
  const compactionId = await seedCompaction(threadId, deletedMatterId);
  const epoch = async () =>
    await testDb
      .select({ epoch: chatThreads.compactionEpoch })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId));
  expect(await epoch()).toEqual([{ epoch: 0 }]);
  await expectDeleted(deletedMatterId);
  // A compaction in flight compares the epoch, so it cannot land either.
  expect(await epoch()).toEqual([{ epoch: 1 }]);
  expect(
    await testDb
      .select({ status: chatThreadCompactions.status })
      .from(chatThreadCompactions)
      .where(eq(chatThreadCompactions.id, compactionId)),
  ).toEqual([{ status: "stale" }]);
  await releaseHold(holdId);
});

test("a chat is held with a compaction that draws on a held matter", async () => {
  const heldMatterId = await seedMatter();
  const holdId = await placeHold(heldMatterId);
  const threadId = await seedThread(null);
  const compactionId = await seedCompaction(threadId, heldMatterId);
  const freeThreadId = await seedThread(null);

  expect(await holdIdsBlocking({ type: "thread", threadId })).toEqual([holdId]);
  expect(
    await holdIdsBlocking({ type: "thread", threadId: freeThreadId }),
  ).toEqual([]);

  const eraseChats = async () => {
    await testDb.transaction(async (raw) => {
      const tx = testTransaction(raw);
      await openAccountDeletion({
        tx,
        organizationIds: [organizationId],
        userId,
      });
      await deleteChatThreadsAndFileLinks({ tx, currentUserId: userId });
    });
  };
  await eraseChats();
  expect(await exists(RECORD_KINDS.chatThreadCompactions, compactionId)).toBe(
    true,
  );
  expect(
    await testDb.$count(chatThreads, eq(chatThreads.id, freeThreadId)),
  ).toBe(0);

  await releaseHold(holdId);
  await eraseChats();
  expect(await exists(RECORD_KINDS.chatThreadCompactions, compactionId)).toBe(
    false,
  );
});

describe("holds of another organization", () => {
  const OTHER_HOLDS = 40;
  let otherOrganizationId: SafeId<"organization">;

  state.beforeAll(async () => {
    otherOrganizationId = mintAuthProviderId<"organization">();
    await testDb.insert(organization).values({
      id: otherOrganizationId,
      name: "Retained records abroad",
      slug: `retained-records-${otherOrganizationId}`,
      createdAt: new Date(clock.now()),
    });
    const workspaceId = createSafeId<"workspace">();
    await testDb.insert(workspaces).values({
      id: workspaceId,
      organizationId: otherOrganizationId,
      name: "Lease dispute",
      reference: workspaceId,
      status: "active",
    });
    await testDb.insert(legalHolds).values(
      Array.from({ length: OTHER_HOLDS }, () => ({
        id: createSafeId<"legalHold">(),
        organizationId: otherOrganizationId,
        scopeType: "matter" as const,
        workspaceId,
        placedBy: userId,
        reason: "Preserve the lease record",
      })),
    );
  });

  afterAll(async () => {
    await testDb
      .delete(legalHolds)
      .where(eq(legalHolds.organizationId, otherOrganizationId));
  });

  const planNodeSchema = v.object({
    "Relation Name": v.optional(v.string()),
    "Actual Rows": v.number(),
    "Actual Loops": v.number(),
    "Rows Removed by Filter": v.optional(v.number(), 0),
    Plans: v.optional(v.array(v.unknown()), []),
  });

  /** The `legal_holds` rows a plan read, the ones it filtered out included. */
  const holdRowsIn = (plan: unknown): number => {
    const node = v.parse(planNodeSchema, plan);
    const own =
      node["Relation Name"] === "legal_holds"
        ? (node["Actual Rows"] + node["Rows Removed by Filter"]) *
          node["Actual Loops"]
        : 0;
    return node.Plans.reduce<number>(
      (total, child) => total + holdRowsIn(child),
      own,
    );
  };

  const explainedSchema = v.tuple([
    v.object({
      "QUERY PLAN": v.tuple([v.object({ Plan: v.unknown() })]),
    }),
  ]);

  test.each(Object.entries(RECORD_KINDS))(
    "are not read for %s",
    async (_name, kind: RecordKind) => {
      const record =
        Object.values(MATTER_DERIVED_RECORDS).find(
          ({ table }) => table === kind.table,
        ) ?? panic("Every record kind has a hold rule");
      const own = await testDb.$count(
        legalHolds,
        and(
          eq(legalHolds.organizationId, organizationId),
          isNull(legalHolds.releasedAt),
        ),
      );
      const inMatter = await seedMatter();
      const recordId = await kind.seed({
        inMatter,
        drawsOn: await seedMatter(),
      });
      const explained = await testDb.transaction(async (tx) => {
        // A table this small is otherwise read whole, whatever the condition.
        for (const setting of ["seqscan", "hashjoin", "mergejoin"]) {
          await tx.execute(sql.raw(`SET LOCAL enable_${setting} = off`));
        }
        return executedRows(
          await tx.execute(
            sql`EXPLAIN (ANALYZE, FORMAT JSON) SELECT ${matterDerivedRecordHeld(record)} FROM ${record.table} WHERE ${kind.id} = ${recordId}`,
          ),
        );
      });
      const [{ "QUERY PLAN": plans }] = v.parse(explainedSchema, explained);
      expect(holdRowsIn(plans[0].Plan)).toBeLessThanOrEqual(own);
    },
  );

  test("do not retain a suggestion", async () => {
    const heldMatterId = await seedMatter();
    const inMatter = await seedMatter();
    const entityId = await seedDocument(inMatter);
    const suggestionId = await seedSuggestion({
      entityId,
      inMatter,
      drawsOn: heldMatterId,
    });
    const holdId = createSafeId<"legalHold">();
    await testDb.insert(legalHolds).values({
      id: holdId,
      organizationId: otherOrganizationId,
      scopeType: "entity",
      entityId: await seedDocument(heldMatterId),
      placedBy: userId,
      reason: "Preserve the lease record",
    });
    const retained = async () => ({
      document: executedRows(
        await testDb.execute(
          sql`SELECT public.stella_hold_retains_document_suggestion(${holdId}, ARRAY[${entityId}]::uuid[]) AS held`,
        ),
      ),
      record: executedRows(
        await testDb.execute(
          sql`SELECT ${matterDerivedRecordHeld(MATTER_DERIVED_RECORDS.docxSuggestions)} AS held FROM ${docxSuggestions} WHERE ${docxSuggestions.id} = ${suggestionId}`,
        ),
      ),
    });
    expect(await retained()).toEqual({
      document: [{ held: false }],
      record: [{ held: false }],
    });

    await testDb
      .update(legalHolds)
      .set({ organizationId })
      .where(eq(legalHolds.id, holdId));
    expect(await retained()).toEqual({
      document: [{ held: true }],
      record: [{ held: true }],
    });
    await releaseHold(holdId);
  });
});

describe("a document whose suggestion draws on another matter", () => {
  const deleteDocument = async (
    workspaceId: SafeId<"workspace">,
    entityId: SafeId<"entity">,
  ) => {
    // The member works in the document's matter only, so row policies hide a
    // suggestion that draws on another one.
    const safeDb = memberDb([workspaceId]);
    return {
      visible: (
        await safeDb(
          async (tx) =>
            await tx
              .select({ id: docxSuggestions.id })
              .from(docxSuggestions)
              .where(eq(docxSuggestions.entityId, entityId)),
        )
      ).unwrap().length,
      result: await Result.gen(() =>
        deleteEntitiesHandler({
          enqueueCleanup: async () => {},
          flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
          safeDb,
          organizationId,
          workspaceId,
          deletedByUserId: userId,
          recordAuditEvent: async () => {},
          body: { entityIds: [entityId] },
        }),
      ),
    };
  };

  test.each([...HOLD_SCOPES])(
    "is not deleted while a %s hold retains it, whatever the member can read",
    async (scope) => {
      const heldMatterId = await seedMatter();
      const matterId = await seedMatter();
      const holdId = await placeHold(heldMatterId, scope);
      const entityId = await seedDocument(matterId);
      const suggestionId = await seedSuggestion({
        entityId,
        inMatter: matterId,
        drawsOn: heldMatterId,
      });

      const refused = await deleteDocument(matterId, entityId);
      expect(refused.visible).toBe(0);
      expect(
        Result.isError(refused.result)
          ? resolveHandlerError(refused.result.error)
          : null,
      ).toMatchObject({
        status: 409,
        code: LEGAL_HOLD_ACTIVE,
        issues: [{ path: holdId }],
      });
      expect(await exists(RECORD_KINDS.docxSuggestions, suggestionId)).toBe(
        true,
      );

      await releaseHold(holdId);
      const deleted = await deleteDocument(matterId, entityId);
      expect(Result.isError(deleted.result)).toBe(false);
      expect(await exists(RECORD_KINDS.docxSuggestions, suggestionId)).toBe(
        false,
      );
    },
  );

  test("is retained by an active hold only", async () => {
    const heldMatterId = await seedMatter();
    const matterId = await seedMatter();
    const holdId = await placeHold(heldMatterId);
    const entityId = await seedDocument(matterId);
    await seedSuggestion({
      entityId,
      inMatter: matterId,
      drawsOn: heldMatterId,
    });
    const answers = async () =>
      executedRows(
        await testDb.execute(sql`
          SELECT
            public.stella_hold_retains_document_suggestion(${holdId}, ARRAY[${entityId}]::uuid[]) AS document,
            public.stella_hold_is_on_matter(${holdId}, ARRAY[${heldMatterId}]::uuid[]) AS held_matter,
            public.stella_hold_is_on_matter(${holdId}, ARRAY[${matterId}]::uuid[]) AS other_matter
        `),
      );
    expect(await answers()).toEqual([
      { document: true, held_matter: true, other_matter: false },
    ]);
    await releaseHold(holdId);
    expect(await answers()).toEqual([
      { document: false, held_matter: false, other_matter: false },
    ]);
  });

  test("is found for the hold's own organization only", async () => {
    const heldMatterId = await seedMatter();
    const matterId = await seedMatter();
    const holdId = await placeHold(heldMatterId);
    const entityId = await seedDocument(matterId);
    await seedSuggestion({
      entityId,
      inMatter: matterId,
      drawsOn: heldMatterId,
    });
    const read = sql`SELECT public.stella_hold_retains_document_suggestion(${holdId}, ARRAY[${entityId}]::uuid[]) AS document`;
    expect(await readAs(testDb, { type: "owner" }, read)).toEqual([
      { document: true },
    ]);
    expect(
      await readAs(testDb, { type: "request", organizationId }, read),
    ).toEqual([{ document: true }]);
    expect(
      await readAs(
        testDb,
        {
          type: "request",
          organizationId: mintAuthProviderId<"organization">(),
        },
        read,
      ),
    ).toEqual([{ document: false }]);
    expect(await readAs(testDb, { type: "tenantless" }, read)).toEqual([
      { document: false },
    ]);
    await releaseHold(holdId);
  });

  test("is deleted beside a held document of its own matter", async () => {
    const matterId = await seedMatter();
    const holdId = await placeHold(matterId, "entity");
    const entityId = await seedDocument(matterId);
    await seedSuggestion({ entityId, inMatter: matterId, drawsOn: matterId });
    const deleted = await deleteDocument(matterId, entityId);
    expect(Result.isError(deleted.result)).toBe(false);
    expect(await testDb.$count(entities, eq(entities.id, entityId))).toBe(0);
    await releaseHold(holdId);
  });
});

describe("a memory a hold retains", () => {
  const handlerContext = (accessible: SafeId<"workspace">[]) => ({
    audit: auditRecorderDouble(() => {}),
    safeDb: memberDb(accessible),
    scopedDb: NO_DB,
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    memberRole: sessionMemberRole("member"),
    getAccessibleWorkspaces: async () =>
      accessible.map((id) => ({ id, status: "active" as const })),
  });

  const suggest = async (id: SafeId<"aiMemory">, createdAt: Date) => {
    await testDb
      .update(aiMemories)
      .set({ status: "suggested", createdAt })
      .where(eq(aiMemories.id, id));
  };

  test("is not deleted by its member until the release", async () => {
    const heldMatterId = await seedMatter();
    const matterId = await seedMatter();
    const holdId = await placeHold(heldMatterId);
    const memoryId = await seedMemory({
      inMatter: matterId,
      drawsOn: heldMatterId,
    });
    const freeId = await seedMemory({ inMatter: matterId, drawsOn: matterId });
    const context = handlerContext([heldMatterId, matterId]);
    const remove = async () =>
      await deleteMemory.handler(
        createTestHandlerContext<Parameters<typeof deleteMemory.handler>[0]>({
          ...context,
          params: { memoryId },
        }),
      );
    const removeBoth = async () =>
      await bulkMutateMemories.handler(
        createTestHandlerContext<
          Parameters<typeof bulkMutateMemories.handler>[0]
        >({
          ...context,
          body: { action: "delete", ids: [memoryId, freeId] },
        }),
      );

    expect(await remove()).toMatchObject({
      code: 409,
      response: { code: LEGAL_HOLD_ACTIVE },
    });
    expect(await removeBoth()).toEqual({
      results: expect.arrayContaining([
        { id: memoryId, outcome: "held" },
        { id: freeId, outcome: "deleted" },
      ]),
    });
    await suggest(memoryId, new Date(clock.now()));
    const dismiss = async () =>
      await updateMemory.handler(
        createTestHandlerContext<Parameters<typeof updateMemory.handler>[0]>({
          ...context,
          params: { memoryId },
          body: { status: "archived" },
        }),
      );
    expect(await dismiss()).toMatchObject({
      code: 409,
      response: { code: LEGAL_HOLD_ACTIVE },
    });
    expect(await exists(RECORD_KINDS.aiMemories, memoryId)).toBe(true);

    await releaseHold(holdId);
    expect(await dismiss()).toEqual({ id: memoryId });
    expect(await exists(RECORD_KINDS.aiMemories, memoryId)).toBe(false);
  });

  test("is not deleted while a hold is on a document its member cannot read", async () => {
    const matterId = await seedMatter();
    const documentId = await seedDocument(matterId, LIST_FACT);
    const holdId = createSafeId<"legalHold">();
    await testDb.insert(legalHolds).values({
      id: holdId,
      organizationId,
      scopeType: "entity",
      workspaceId: null,
      entityId: documentId,
      placedBy: userId,
      reason: "Preserve the supply dispute record",
    });
    const memoryId = await seedMemory({
      inMatter: matterId,
      drawsOn: matterId,
    });
    const safeDb = memberDb([matterId]);
    expect(
      (
        await safeDb(async (tx) => ({
          memories: await tx.$count(aiMemories, eq(aiMemories.id, memoryId)),
          documents: await tx.$count(entities, eq(entities.id, documentId)),
        }))
      ).unwrap(),
    ).toEqual({ memories: 1, documents: 0 });

    const remove = async () =>
      await deleteMemory.handler(
        createTestHandlerContext<Parameters<typeof deleteMemory.handler>[0]>({
          ...handlerContext([matterId]),
          params: { memoryId },
        }),
      );
    expect(await remove()).toMatchObject({
      code: 409,
      response: {
        code: LEGAL_HOLD_ACTIVE,
        issues: expect.arrayContaining([
          expect.objectContaining({ path: holdId, code: "entity" }),
        ]),
      },
    });
    expect(await exists(RECORD_KINDS.aiMemories, memoryId)).toBe(true);

    await releaseHold(holdId);
    expect(await remove()).not.toMatchObject({ code: 409 });
    expect(await exists(RECORD_KINDS.aiMemories, memoryId)).toBe(false);
  });

  test("outlives the expiry of unreviewed suggestions until the release", async () => {
    const heldMatterId = await seedMatter();
    const matterId = await seedMatter();
    const holdId = await placeHold(heldMatterId);
    const heldId = await seedMemory({
      inMatter: matterId,
      drawsOn: heldMatterId,
    });
    const freeId = await seedMemory({ inMatter: matterId, drawsOn: matterId });
    const expired = new Date("2000-01-01T00:00:00.000Z");
    await suggest(heldId, expired);
    await suggest(freeId, expired);

    await runTask(curateAiMemories);
    expect(await exists(RECORD_KINDS.aiMemories, heldId)).toBe(true);
    expect(await exists(RECORD_KINDS.aiMemories, freeId)).toBe(false);

    await releaseHold(holdId);
    await runTask(curateAiMemories);
    expect(await exists(RECORD_KINDS.aiMemories, heldId)).toBe(false);
  });

  test("outlives its author's account until the release", async () => {
    const heldMatterId = await seedMatter();
    const matterId = await seedMatter();
    const holdId = await placeHold(heldMatterId);
    const heldId = await seedMemory({
      inMatter: matterId,
      drawsOn: heldMatterId,
    });
    const freeId = await seedMemory({ inMatter: matterId, drawsOn: matterId });
    await suggest(heldId, new Date(clock.now()));
    await suggest(freeId, new Date(clock.now()));
    const eraseMemories = async () => {
      await testDb.transaction(async (raw) => {
        const tx = testTransaction(raw);
        await openAccountDeletion({
          tx,
          organizationIds: [organizationId],
          userId,
        });
        await deletePersonalAiMemories({ tx, currentUserId: userId });
      });
    };
    await eraseMemories();
    expect(await exists(RECORD_KINDS.aiMemories, heldId)).toBe(true);
    expect(await exists(RECORD_KINDS.aiMemories, freeId)).toBe(false);

    await releaseHold(holdId);
    await eraseMemories();
    expect(await exists(RECORD_KINDS.aiMemories, heldId)).toBe(false);
  });
});
