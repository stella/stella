import { panic, Result } from "better-result";
/**
 * The compactor summarizes a thread for its owner under the owner's current
 * organization and matter membership, so nothing from a matter the owner can
 * no longer open reaches the model. Driven against a real (PGlite) database;
 * the model, the AI settings and the budget are fakes.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  type Mock,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { readFailureBrand } from "@stll/errors";
import { rejectionOf } from "@stll/property-testing/rejection";

import { member } from "@/api/db/auth-schema";
import {
  chatMessages,
  chatThreadCompactions,
  chatThreads,
  workspaceMembers,
} from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import * as aiConfigLoader from "@/api/lib/ai-config-loader";
import * as captureModule from "@/api/lib/analytics/capture";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import * as compactionBudget from "@/api/lib/chat/compaction-budget";
import { ChatCompactionError } from "@/api/lib/chat/thread-compaction";
import { callGivingWay } from "@/api/lib/db/advisory-lock-poll";
import { AggregateLockBusy } from "@/api/lib/db/aggregate-lock";
import { logger } from "@/api/lib/observability/logger";
import type {
  SchedulerDb,
  SchedulerTask,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import * as modelTransport from "@/api/lib/tanstack-ai-generate";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import {
  unwaitedEgressHold,
  withFreeStoredContentEgress,
} from "@/api/tests/helpers/stored-content-egress";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

import {
  createChatThreadCompactor,
  OWNER_ACCESS_LOST_REASON,
} from "./chat-thread-compactor";

setDefaultTimeout(120_000);

const { testDb, ids } = await getRlsFixture();
const compactChatThreads = createChatThreadCompactor({
  database: applicationRoleDatabase(testDb),
  withStoredContentEgress: withFreeStoredContentEgress,
});

const originalOrganizationMember = (
  await testDb
    .select()
    .from(member)
    .where(eq(member.id, ids.memberA1org))
    .limit(1)
).at(0);
const originalMatterMembers = await testDb.query.workspaceMembers.findMany({
  where: { userId: { eq: ids.userA1 } },
});
if (!originalOrganizationMember || originalMatterMembers.length === 0) {
  panic("Compactor fixture is incomplete");
}

const SUMMARY_MARKDOWN = [
  "## Goal",
  "Continue the matter.",
  "",
  "## Constraints",
  "- None",
  "",
  "## Progress",
  "### Done",
  "- Reviewed the transcript",
  "### In Progress",
  "- None",
  "### Blocked",
  "- None",
  "",
  "## Key Decisions",
  "- None",
  "",
  "## Next Steps",
  "- Continue",
  "",
  "## Critical Context",
  "- None",
  "",
  "<read-files>",
  "</read-files>",
  "<modified-files>",
  "</modified-files>",
].join("\n");

let settingsSpy: Mock<typeof aiConfigLoader.loadOrgAISettings>;
let budgetSpy: Mock<typeof compactionBudget.resolveChatCompactionBudget>;
let modelSpy: Mock<typeof modelTransport.generateTanStackTextForTask>;
const logs = installRecordingLogger();
const seededThreadIds: SafeId<"chatThread">[] = [];

beforeEach(() => {
  settingsSpy = spyOn(aiConfigLoader, "loadOrgAISettings");
  budgetSpy = spyOn(compactionBudget, "resolveChatCompactionBudget");
  modelSpy = spyOn(modelTransport, "generateTanStackTextForTask");

  settingsSpy.mockReset();
  budgetSpy.mockReset();
  modelSpy.mockReset();
  logs.records.length = 0;
  settingsSpy.mockImplementation(async () =>
    Result.ok({
      orgAIConfig: null,
      promptCachingEnabled: false,
      managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
    }),
  );
  budgetSpy.mockImplementation(() => ({ preserveTokens: 1, triggerTokens: 1 }));
  modelSpy.mockImplementation(async () => SUMMARY_MARKDOWN);
});

afterEach(async () => {
  mock.restore();
  if (seededThreadIds.length > 0) {
    // Cascades to the seeded messages and checkpoints.
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
    seededThreadIds.length = 0;
  }
  await testDb
    .insert(member)
    .values(originalOrganizationMember)
    .onConflictDoNothing();
  await testDb
    .insert(workspaceMembers)
    .values(originalMatterMembers)
    .onConflictDoNothing();
});

afterAll(async () => {
  settingsSpy.mockRestore();
  budgetSpy.mockRestore();
  modelSpy.mockRestore();
  logs.restore();
  await releaseRlsFixture();
});

/** Seed a thread owned by `userA1`, due for compaction, with messages naming
 *  the thread so a test can tell which thread reached the model. */
const seedDueThread = async (
  dataWorkspaceIds: SafeId<"workspace">[],
  workspaceId: SafeId<"workspace"> | null = ids.wsA1,
): Promise<SafeId<"chatThread">> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Compactor test thread",
    workspaceId,
    dataWorkspaceIds,
    compactionScheduledAt: new Date(Date.now() - 60_000),
  });
  seededThreadIds.push(threadId);
  const base = Date.parse("2026-03-01T00:00:00.000Z");
  await testDb.insert(chatMessages).values(
    Array.from({ length: 6 }, (_, index) => ({
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      threadId,
      userId: ids.userA1,
      workspaceId,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: toPersistedChatMessageContentV3({
        data: [
          { type: "text" as const, content: `${threadId} message ${index}` },
        ],
      }),
      createdAt: new Date(base + index),
    })),
  );
  return threadId;
};

const runCompactor = async (
  task: SchedulerTask = compactChatThreads,
  signal: AbortSignal = new AbortController().signal,
) => {
  await task(
    asTestRaw<SchedulerTaskContext>({
      db: asTestRaw<SchedulerDb>(testDb),
      logger,
      signal,
    }),
  );
};

const promptsSentToModel = (): string[] =>
  modelSpy.mock.calls.flatMap(([{ prompt }]) =>
    prompt === undefined ? [] : [prompt],
  );

const readThread = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({ compactionScheduledAt: chatThreads.compactionScheduledAt })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
      .limit(1)
  ).at(0);

const readCheckpoints = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select({ status: chatThreadCompactions.status })
    .from(chatThreadCompactions)
    .where(eq(chatThreadCompactions.threadId, threadId));

const accessLostLogs = () =>
  logs
    .at("WARN")
    .filter(
      (record) =>
        record.message === "scheduler.chat_compactor_owner_access_lost",
    );

describe("chat thread compactor", () => {
  test("a thread is compacted while its owner keeps access", async () => {
    const threadId = await seedDueThread([ids.wsA1, ids.wsA2]);

    await runCompactor();

    expect(await readCheckpoints(threadId)).toEqual([{ status: "active" }]);
    expect(
      promptsSentToModel().filter((prompt) => prompt.includes(threadId)),
    ).toHaveLength(1);
    expect(await readThread(threadId)).toEqual({
      compactionScheduledAt: null,
    });
    expect(accessLostLogs()).toEqual([]);
  });

  test("a thread marked before its member moved it to their computer leaves the queue unread", async () => {
    const threadId = await seedDueThread([ids.wsA1]);
    await testDb
      .update(chatThreads)
      .set({
        chatLocalRunTarget: {
          kind: "local",
          harness: "codex",
          model: "gpt-5-codex",
          approvals: "ask",
          reasoningEffort: null,
        },
      })
      .where(eq(chatThreads.id, threadId));

    await runCompactor();

    expect(
      promptsSentToModel().filter((prompt) => prompt.includes(threadId)),
    ).toEqual([]);
    expect(await readCheckpoints(threadId)).toEqual([]);
    expect(await readThread(threadId)).toEqual({
      compactionScheduledAt: null,
    });
  });

  test("uses the current authorized data scope at provider dispatch", async () => {
    const threadId = await seedDueThread([ids.wsA1]);
    settingsSpy.mockImplementation(async () => {
      const firstMessage = await testDb.query.chatMessages.findFirst({
        where: { threadId: { eq: threadId } },
        orderBy: { createdAt: "asc" },
      });
      if (firstMessage === undefined) {
        panic("Expected a seeded compaction message");
      }
      await testDb.transaction(async (tx) => {
        await tx
          .update(chatThreads)
          .set({ dataWorkspaceIds: [ids.wsA1, ids.wsA2] })
          .where(eq(chatThreads.id, threadId));
        await tx
          .update(chatMessages)
          .set({
            content: toPersistedChatMessageContentV3({
              data: [
                {
                  type: "text",
                  content: `current matter id ${ids.wsA2}`,
                },
              ],
            }),
          })
          .where(eq(chatMessages.id, firstMessage.id));
      });
      return Result.ok({
        orgAIConfig: null,
        promptCachingEnabled: false,
        managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
      });
    });

    await runCompactor();

    const request = modelSpy.mock.calls
      .map(([options]) => options)
      .find(({ prompt }) => prompt?.includes(ids.wsA2));
    expect(request?.tenantWorkspaceIds).toEqual([ids.wsA1, ids.wsA2]);
    expect(await readCheckpoints(threadId)).toEqual([{ status: "active" }]);
  });

  test("a thread is not compacted when its owner has left the organization", async () => {
    const threadId = await seedDueThread([ids.wsA1]);
    await testDb.delete(member).where(eq(member.id, ids.memberA1org));

    await runCompactor();

    expect(await readCheckpoints(threadId)).toEqual([]);
    expect(
      promptsSentToModel().filter((prompt) => prompt.includes(threadId)),
    ).toEqual([]);
    // Settled as drained, so the claim does not select it again until the
    // owner's next send marks it due.
    expect(await readThread(threadId)).toEqual({
      compactionScheduledAt: null,
    });
    expect(accessLostLogs()).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          "thread.id": threadId,
          "thread.skip_reason": OWNER_ACCESS_LOST_REASON.ORGANIZATION,
        }),
      }),
    );
  });

  test("a thread is not compacted when its owner no longer has access to one of its matters", async () => {
    const revokedThreadId = await seedDueThread([ids.wsA1, ids.wsA2]);
    const keptThreadId = await seedDueThread([ids.wsA1]);
    await testDb
      .delete(workspaceMembers)
      .where(eq(workspaceMembers.id, ids.memberA1wsA2));

    await runCompactor();

    expect(await readCheckpoints(revokedThreadId)).toEqual([]);
    expect(
      promptsSentToModel().filter((prompt) => prompt.includes(revokedThreadId)),
    ).toEqual([]);
    expect(await readThread(revokedThreadId)).toEqual({
      compactionScheduledAt: null,
    });
    expect(accessLostLogs()).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          "thread.id": revokedThreadId,
          "thread.skip_reason": OWNER_ACCESS_LOST_REASON.THREAD,
        }),
      }),
    );

    // A thread whose matters all stay readable still compacts in the same run.
    expect(await readCheckpoints(keptThreadId)).toEqual([{ status: "active" }]);
    expect(
      promptsSentToModel().filter((prompt) => prompt.includes(keptThreadId)),
    ).toHaveLength(1);
  });

  test("an owner removed after the access check is not compacted, even on a thread outside any matter", async () => {
    // Thread RLS checks a thread outside any matter against the organization
    // id only, so the owner's handle alone would still read it.
    const threadId = await seedDueThread([], null);
    // The settings load runs after the run's first access check and before
    // the transcript is read.
    settingsSpy.mockImplementation(async () => {
      await testDb.delete(member).where(eq(member.id, ids.memberA1org));
      return Result.ok({
        orgAIConfig: null,
        promptCachingEnabled: false,
        managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
      });
    });

    await runCompactor();

    expect(settingsSpy).toHaveBeenCalled();
    expect(modelSpy).not.toHaveBeenCalled();
    expect(await readCheckpoints(threadId)).toEqual([]);
    expect(await readThread(threadId)).toEqual({
      compactionScheduledAt: null,
    });
    expect(accessLostLogs()).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          "thread.id": threadId,
          "thread.skip_reason": OWNER_ACCESS_LOST_REASON.ORGANIZATION,
        }),
      }),
    );
  });

  test("an owner removed at the dispatch seam reaches no provider", async () => {
    const threadId = await seedDueThread([], null);
    const task = createChatThreadCompactor({
      beforeDispatchAuthorization: async () => {
        await testDb.delete(member).where(eq(member.id, ids.memberA1org));
      },
      database: applicationRoleDatabase(testDb),
      withStoredContentEgress: withFreeStoredContentEgress,
    });

    await runCompactor(task);

    expect(modelSpy).not.toHaveBeenCalled();
    expect(await readCheckpoints(threadId)).toEqual([]);
    expect(accessLostLogs()).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          "thread.id": threadId,
          "thread.skip_reason": OWNER_ACCESS_LOST_REASON.ORGANIZATION,
        }),
      }),
    );
  });

  test("a matter removal at the dispatch seam reaches no provider", async () => {
    const threadId = await seedDueThread([ids.wsA1, ids.wsA2]);
    const task = createChatThreadCompactor({
      beforeDispatchAuthorization: async () => {
        await testDb
          .delete(workspaceMembers)
          .where(eq(workspaceMembers.id, ids.memberA1wsA2));
      },
      database: applicationRoleDatabase(testDb),
      withStoredContentEgress: withFreeStoredContentEgress,
    });

    await runCompactor(task);

    expect(modelSpy).not.toHaveBeenCalled();
    expect(await readCheckpoints(threadId)).toEqual([]);
    expect(accessLostLogs()).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          "thread.id": threadId,
          "thread.skip_reason": OWNER_ACCESS_LOST_REASON.THREAD,
        }),
      }),
    );
  });

  test("thread deletion at the dispatch seam reaches no provider", async () => {
    const threadId = await seedDueThread([ids.wsA1]);
    const task = createChatThreadCompactor({
      beforeDispatchAuthorization: async () => {
        await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
      },
      database: applicationRoleDatabase(testDb),
      withStoredContentEgress: withFreeStoredContentEgress,
    });

    await runCompactor(task);

    expect(modelSpy).not.toHaveBeenCalled();
    expect(await readCheckpoints(threadId)).toEqual([]);
    expect(accessLostLogs()).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          "thread.id": threadId,
          "thread.skip_reason": OWNER_ACCESS_LOST_REASON.THREAD,
        }),
      }),
    );
  });

  test("an owner removed while the summary is generated gets no checkpoint", async () => {
    const threadId = await seedDueThread([], null);
    modelSpy.mockImplementation(async () => {
      await testDb.delete(member).where(eq(member.id, ids.memberA1org));
      return SUMMARY_MARKDOWN;
    });

    await runCompactor();

    expect(
      promptsSentToModel().filter((prompt) => prompt.includes(threadId)),
    ).toHaveLength(1);
    expect(await readCheckpoints(threadId)).toEqual([]);
    expect(accessLostLogs()).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          "thread.id": threadId,
          "thread.skip_reason": OWNER_ACCESS_LOST_REASON.ORGANIZATION,
        }),
      }),
    );
  });

  test("a fence that stays held settles the thread as failed and leaves its checkpoint untouched", async () => {
    const threadId = await seedDueThread([ids.wsA1]);
    const captured: unknown[] = [];
    const captureSpy = spyOn(captureModule, "captureError");
    captureSpy.mockImplementation((error) => {
      captured.push(error);
    });
    let ran = false;
    const task = createChatThreadCompactor({
      database: applicationRoleDatabase(testDb),
      withStoredContentEgress: async () =>
        Result.err(
          new AggregateLockBusy({
            aggregate: "chatStoredContentEgress",
            message: "Chat stored-content egress fence stayed held",
          }),
        ),
    });
    modelSpy.mockImplementation(async () => {
      ran = true;
      return SUMMARY_MARKDOWN;
    });

    await runCompactor(task);

    expect(ran).toBe(false);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toBeInstanceOf(ChatCompactionError);
    expect(
      captured[0] instanceof ChatCompactionError ? captured[0].cause : null,
    ).toBeInstanceOf(AggregateLockBusy);
    expect(await readCheckpoints(threadId)).toEqual([]);
    // Settled as failed: still queued, one more attempt counted.
    const settled = (
      await testDb
        .select({
          attempts: chatThreads.compactionAttempts,
          scheduledAt: chatThreads.compactionScheduledAt,
        })
        .from(chatThreads)
        .where(eq(chatThreads.id, threadId))
    ).at(0);
    expect(settled?.attempts).toBe(1);
    expect(settled?.scheduledAt).not.toBeNull();
  });

  test("a run that outlives its deadline is reported as a deadline", async () => {
    const threadId = await seedDueThread([ids.wsA1]);
    const captured: unknown[] = [];
    const captureSpy = spyOn(captureModule, "captureError");
    captureSpy.mockImplementation((error) => {
      captured.push(error);
    });
    modelSpy.mockImplementation(async ({ abortSignal }) => {
      await new Promise<void>((resolve) => {
        abortSignal?.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
      abortSignal?.throwIfAborted();
      return SUMMARY_MARKDOWN;
    });
    // Like the dedicated connection, the fence refuses to return once its
    // signal has fired.
    const task = createChatThreadCompactor({
      compactionTimeoutMs: 20,
      database: applicationRoleDatabase(testDb),
      withStoredContentEgress: async ({ signal, work }) => {
        const value = await work(unwaitedEgressHold);
        signal.throwIfAborted();
        return Result.ok(value);
      },
    });

    await runCompactor(task);

    expect(captured).toHaveLength(1);
    expect(readFailureBrand(captured[0])?.reason).toBe(
      "work_deadline_exceeded",
    );
    expect(await readCheckpoints(threadId)).toEqual([]);
    expect((await readThread(threadId))?.compactionScheduledAt).not.toBeNull();
  });

  test("a run stopped by the scheduler is reported as a cancellation", async () => {
    const threadId = await seedDueThread([ids.wsA1]);
    const captured: unknown[] = [];
    const captureSpy = spyOn(captureModule, "captureError");
    captureSpy.mockImplementation((error) => {
      captured.push(error);
    });
    const stop = new AbortController();
    modelSpy.mockImplementation(async ({ abortSignal }) => {
      stop.abort();
      abortSignal?.throwIfAborted();
      return SUMMARY_MARKDOWN;
    });
    // Like the dedicated connection, the fence refuses to return once its
    // signal has fired.
    const task = createChatThreadCompactor({
      database: applicationRoleDatabase(testDb),
      withStoredContentEgress: async ({ signal, work }) => {
        const value = await work(unwaitedEgressHold);
        signal.throwIfAborted();
        return Result.ok(value);
      },
    });

    const stopped = await rejectionOf(runCompactor(task, stop.signal));

    expect(stopped).toMatchObject({ message: "SchedulerAborted" });

    expect(captured).toHaveLength(1);
    expect(readFailureBrand(captured[0])?.reason).toBe("work_cancelled");
    expect(await readCheckpoints(threadId)).toEqual([]);
    expect((await readThread(threadId))?.compactionScheduledAt).not.toBeNull();
  });

  describe("a run that makes way for a waiter", () => {
    /** Runs the compactor while somebody waits once the model is writing. */
    const runWithWaiter = async () => {
      const writing = Promise.withResolvers<undefined>();
      const stopReasons: unknown[] = [];
      modelSpy.mockImplementation(async ({ abortSignal }) => {
        const stopped = Promise.withResolvers<undefined>();
        abortSignal?.addEventListener(
          "abort",
          () => {
            stopped.resolve(undefined);
          },
          { once: true },
        );
        writing.resolve(undefined);
        await stopped.promise;
        stopReasons.push(abortSignal?.reason);
        abortSignal?.throwIfAborted();
        return SUMMARY_MARKDOWN;
      });
      await runCompactor(
        createChatThreadCompactor({
          database: applicationRoleDatabase(testDb),
          withStoredContentEgress: async ({ work }) =>
            Result.ok(
              await work({
                giveWay: async (call) =>
                  await callGivingWay({
                    call,
                    captureQuestionFailure: async () => await Promise.resolve(),
                    isWaitedFor: async () => await Promise.resolve(true),
                    pause: async () => {
                      await writing.promise;
                    },
                  }),
              }),
            ),
        }),
      );
      // The waiter ended the call; the run's own deadline is a TimeoutError.
      expect(stopReasons).toEqual([
        expect.objectContaining({ name: "AbortError" }),
      ]);
      modelSpy.mockClear();
      modelSpy.mockImplementation(async () => SUMMARY_MARKDOWN);
    };

    const readAttempts = async (threadId: SafeId<"chatThread">) =>
      await testDb
        .select({ attempts: chatThreads.compactionAttempts })
        .from(chatThreads)
        .where(eq(chatThreads.id, threadId));

    test("keeps nothing, counts no failure and is summarized by the next run", async () => {
      const threadId = await seedDueThread([ids.wsA1]);

      await runWithWaiter();

      expect(await readCheckpoints(threadId)).toEqual([]);
      expect(await readAttempts(threadId)).toEqual([{ attempts: 0 }]);
      expect(
        logs
          .at("INFO")
          .find((record) => record.message === "scheduler.chat_compactor")
          ?.attributes,
      ).toMatchObject({ "thread.failed": 0, "thread.gave_way": 1 });

      await runCompactor();

      expect(promptsSentToModel()).toEqual([expect.stringContaining(threadId)]);
      expect(await readCheckpoints(threadId)).toEqual([{ status: "active" }]);
    });

    test("is not summarized again once its owner was removed", async () => {
      const threadId = await seedDueThread([ids.wsA1]);

      await runWithWaiter();
      await testDb.delete(member).where(eq(member.id, ids.memberA1org));
      await runCompactor();

      expect(modelSpy).not.toHaveBeenCalled();
      expect(await readCheckpoints(threadId)).toEqual([]);
      expect((await readThread(threadId))?.compactionScheduledAt).toBeNull();
    });
  });
});
