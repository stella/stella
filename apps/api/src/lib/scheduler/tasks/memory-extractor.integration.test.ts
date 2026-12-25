import { panic, Result } from "better-result";
/**
 * The memory extractor acts for each compaction's thread owner as they stand
 * when it runs: an owner who left the organization has nothing read or
 * suggested, and an owner who left the matter gets no matter memory from it.
 * Driven against a real (PGlite) database; the model is a fake.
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
import { eq, inArray, sql } from "drizzle-orm";

import type { ChatLocalRunTarget } from "@stll/api-contract/chat-run-target";
import { createTestState } from "@stll/test-state";

import { member, user } from "@/api/db/auth-schema";
import {
  aiMemories,
  chatMessages,
  chatThreadCompactions,
  chatThreads,
  organizationSettings,
  workspaceMembers,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import * as aiConfigLoader from "@/api/lib/ai-config-loader";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import {
  THREAD_STORED_CONTENT_SEND_MODE,
  threadStoredContentIsRawSql,
  threadStoredContentSendModeOf,
} from "@/api/lib/chat/thread-stored-content-send-mode";
import * as compactionTranscript from "@/api/lib/memory/compaction-transcript";
import * as memoryDedup from "@/api/lib/memory/memory-dedup";
import { logger } from "@/api/lib/observability/logger";
import { createMemoryExtractorTask } from "@/api/lib/scheduler/tasks/memory-extractor";
import { buildSettleMemoryExtractionQueueQuery } from "@/api/lib/scheduler/tasks/memory-extractor-queue";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import * as tanstackGenerate from "@/api/lib/tanstack-ai-generate";
import { seedActiveChatCompaction } from "@/api/tests/helpers/chat-compaction-checkpoint";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

setDefaultTimeout(120_000);

const { testDb, ids } = await getRlsFixture();
const database = applicationRoleDatabase(testDb);
const extractMemories = createMemoryExtractorTask({ database });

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
const originalSettings = (
  await testDb
    .select()
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, ids.orgA))
    .limit(1)
).at(0);
if (
  !originalOrganizationMember ||
  originalMatterMembers.length === 0 ||
  !originalSettings
) {
  panic("Memory extractor fixture is incomplete");
}

const USER_TRANSCRIPT = "Always draft memos in plain English.";
const MATTER_TRANSCRIPT = "The landlord agreed to waive the deposit.";
const PREFERENCE = "Prefers memos in plain English.";
const MATTER_FACT = "The landlord waived the deposit.";

const userThreadId = createSafeId<"chatThread">();
const matterThreadId = createSafeId<"chatThread">();
const userMessageId = createSafeId<"chatMessage">();
const matterMessageId = createSafeId<"chatMessage">();
const threadIds = [userThreadId, matterThreadId];
const messageIds = [userMessageId, matterMessageId];

let settingsSpy: Mock<typeof aiConfigLoader.loadOrgAISettings>;
let generateSpy: Mock<typeof tanstackGenerate.generateTanStackObjectForTask>;
let transcriptSpy: Mock<typeof compactionTranscript.loadCompactionTranscript>;
let warnSpy: Mock<typeof logger.warn>;
let dedupSpy: Mock<typeof memoryDedup.createMemoryDedupIdentity>;
const state = createTestState({ file: import.meta.path, config: env });

const originalGrants = env.API_FEATURE_ACCESS_GRANTS;
const originalUser =
  (
    await testDb
      .select({
        emailVerified: user.emailVerified,
        memoryInAnswers: user.memoryInAnswers,
      })
      .from(user)
      .where(eq(user.id, ids.userA1))
  ).at(0) ?? panic("Memory fixture user missing");

/** The model's reply, after `beforeReply` runs while the call is in flight. */
const fakeExtraction = (beforeReply?: () => Promise<void>) =>
  asTestRaw<typeof tanstackGenerate.generateTanStackObjectForTask>(async () => {
    await beforeReply?.();
    return {
      candidates: [
        { kind: "preference", content: PREFERENCE },
        { kind: "fact", content: MATTER_FACT },
      ],
    };
  });

const runExtractor = async (db: typeof testDb = testDb) => {
  await extractMemories(
    asTestRaw<SchedulerTaskContext>({
      db,
      logger,
      signal: new AbortController().signal,
    }),
  );
};

const seedThread = async ({
  messageId,
  text,
  threadId,
  workspaceId,
}: {
  messageId: SafeId<"chatMessage">;
  text: string;
  threadId: SafeId<"chatThread">;
  workspaceId: SafeId<"workspace"> | null;
}) => {
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Memory extraction",
    workspaceId,
    dataWorkspaceIds: workspaceId === null ? [] : [workspaceId],
  });
  await testDb.insert(chatMessages).values({
    id: messageId,
    threadId,
    userId: ids.userA1,
    workspaceId,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: text }],
    }),
  });
  const compactionId = await seedActiveChatCompaction({
    firstKeptMessageId: messageId,
    firstSummarizedMessageId: messageId,
    lastSummarizedMessageId: messageId,
    summarizedMessageCount: 1,
    testDb,
    threadId,
  });
  return { compactionId, workspaceId };
};

const setOwnerMemoryInAnswers = async (enabled: boolean) => {
  await testDb
    .update(user)
    .set({ memoryInAnswers: enabled })
    .where(eq(user.id, ids.userA1));
};

const readCompactions = async () =>
  await testDb
    .select({
      threadId: chatThreadCompactions.threadId,
      memoryExtractedAt: chatThreadCompactions.memoryExtractedAt,
    })
    .from(chatThreadCompactions)
    .where(inArray(chatThreadCompactions.threadId, threadIds));

const readSuggestions = async () =>
  await testDb
    .select({
      content: aiMemories.content,
      createdBy: aiMemories.createdBy,
      scope: aiMemories.scope,
      status: aiMemories.status,
      userId: aiMemories.userId,
      workspaceId: aiMemories.workspaceId,
    })
    .from(aiMemories)
    .where(inArray(aiMemories.sourceMessageId, messageIds));

const transcriptThreads = () =>
  transcriptSpy.mock.calls.map(([options]) => options.threadId);

const accessLossWarnings = () =>
  warnSpy.mock.calls.filter(
    ([event]) => event === "scheduler.memory_extractor_owner_access_lost",
  );

beforeEach(async () => {
  settingsSpy = spyOn(aiConfigLoader, "loadOrgAISettings");
  generateSpy = spyOn(tanstackGenerate, "generateTanStackObjectForTask");
  transcriptSpy = spyOn(compactionTranscript, "loadCompactionTranscript");
  warnSpy = spyOn(logger, "warn");
  dedupSpy = spyOn(memoryDedup, "createMemoryDedupIdentity");

  state.setConfig("FEATURE_AI_MEMORY", true);
  state.setConfig("API_FEATURE_ACCESS_GRANTS", {
    ...originalGrants,
    "ai-memory": [{ type: "organization", organizationId: ids.orgA }],
  });
  await testDb
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, ids.userA1));
  settingsSpy.mockReset();
  generateSpy.mockReset();
  transcriptSpy.mockClear();
  warnSpy.mockClear();
  dedupSpy.mockClear();
  settingsSpy.mockImplementation(async () =>
    Result.ok({
      orgAIConfig: null,
      promptCachingEnabled: false,
      managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
    }),
  );
  generateSpy.mockImplementation(fakeExtraction());

  const enabledAt = new Date(Date.now() - 60_000);
  await testDb
    .update(organizationSettings)
    .set({
      memoryExtractionEnabled: true,
      memoryExtractionEnabledAt: enabledAt,
      memoryExtractionScheduledAt: enabledAt,
    })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  const seeded = [
    await seedThread({
      messageId: userMessageId,
      text: USER_TRANSCRIPT,
      threadId: userThreadId,
      workspaceId: null,
    }),
    await seedThread({
      messageId: matterMessageId,
      text: MATTER_TRANSCRIPT,
      threadId: matterThreadId,
      workspaceId: ids.wsA1,
    }),
  ];
  for (const { compactionId, workspaceId } of seeded) {
    await testDb
      .update(chatThreadCompactions)
      .set({
        memoryExtractionOrganizationId: ids.orgA,
        memoryExtractionConsentAt: enabledAt,
        memoryExtractionDataWorkspaceIds:
          workspaceId === null ? [] : [workspaceId],
      })
      .where(eq(chatThreadCompactions.id, compactionId));
  }
});

afterEach(async () => {
  mock.restore();
  await testDb.update(user).set(originalUser).where(eq(user.id, ids.userA1));
  await testDb
    .delete(aiMemories)
    .where(inArray(aiMemories.sourceMessageId, messageIds));
  await testDb
    .delete(chatThreadCompactions)
    .where(inArray(chatThreadCompactions.threadId, threadIds));
  await testDb.delete(chatMessages).where(inArray(chatMessages.id, messageIds));
  await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  await testDb
    .update(organizationSettings)
    .set({
      memoryExtractionEnabled: originalSettings.memoryExtractionEnabled,
      memoryExtractionEnabledAt: originalSettings.memoryExtractionEnabledAt,
      memoryExtractionScheduledAt: originalSettings.memoryExtractionScheduledAt,
    })
    .where(eq(organizationSettings.organizationId, ids.orgA));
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
  generateSpy.mockRestore();
  transcriptSpy.mockRestore();
  warnSpy.mockRestore();
  dedupSpy.mockRestore();
  await releaseRlsFixture();
});

describe("memory extraction for a compaction's owner", () => {
  test("queued extraction requires FEATURE_AI_MEMORY deployment flag", async () => {
    state.setConfig("FEATURE_AI_MEMORY", false);
    await runExtractor();
    expect(generateSpy).not.toHaveBeenCalled();
    expect(await readSuggestions()).toEqual([]);
  });
  test("suggests nothing while the owner has memory in answers off, and settles their compactions", async () => {
    await setOwnerMemoryInAnswers(false);
    await runExtractor();
    expect(generateSpy).not.toHaveBeenCalled();
    expect(await readSuggestions()).toEqual([]);
    // Settled, so the owner's choice cannot hold the organization's slots.
    expect(
      (await readCompactions()).every(
        ({ memoryExtractedAt }) => memoryExtractedAt !== null,
      ),
    ).toBe(true);

    // Turning it back on does not reach back to what was settled meanwhile.
    await setOwnerMemoryInAnswers(true);
    await runExtractor();
    expect(generateSpy).not.toHaveBeenCalled();
    expect(await readSuggestions()).toEqual([]);
  });

  test("writes nothing when the owner turns memory in answers off while the model runs", async () => {
    generateSpy.mockImplementation(
      fakeExtraction(async () => {
        await setOwnerMemoryInAnswers(false);
      }),
    );
    await runExtractor();
    expect(generateSpy).toHaveBeenCalled();
    expect(await readSuggestions()).toEqual([]);
    expect(
      (await readCompactions()).every(
        ({ memoryExtractedAt }) => memoryExtractedAt !== null,
      ),
    ).toBe(true);
  });

  test("suggests user and matter memories while the owner keeps access", async () => {
    await runExtractor();

    expect(new Set(transcriptThreads())).toEqual(new Set(threadIds));
    const prompts = generateSpy.mock.calls.map(([options]) => options.prompt);
    expect(prompts.some((prompt) => prompt?.includes(USER_TRANSCRIPT))).toBe(
      true,
    );
    expect(prompts.some((prompt) => prompt?.includes(MATTER_TRANSCRIPT))).toBe(
      true,
    );
    const suggestions = await readSuggestions();
    expect(suggestions).toHaveLength(2);
    expect(suggestions).toEqual(
      expect.arrayContaining([
        {
          content: PREFERENCE,
          createdBy: ids.userA1,
          scope: "user",
          status: "suggested",
          userId: ids.userA1,
          workspaceId: null,
        },
        {
          content: MATTER_FACT,
          createdBy: ids.userA1,
          scope: "workspace",
          status: "suggested",
          userId: null,
          workspaceId: ids.wsA1,
        },
      ]),
    );
    const compactions = await readCompactions();
    expect(compactions).toHaveLength(2);
    expect(compactions.every((row) => row.memoryExtractedAt !== null)).toBe(
      true,
    );
    expect(accessLossWarnings()).toEqual([]);
  });

  test("settles without reading when the owner has left the organization", async () => {
    await testDb.delete(member).where(eq(member.id, ids.memberA1org));

    await runExtractor();

    expect(transcriptSpy).not.toHaveBeenCalled();
    expect(generateSpy).not.toHaveBeenCalled();
    expect(await readSuggestions()).toEqual([]);
    const compactions = await readCompactions();
    expect(compactions).toHaveLength(2);
    expect(compactions.every((row) => row.memoryExtractedAt !== null)).toBe(
      true,
    );
    expect(
      accessLossWarnings().map(
        ([, attributes]) => attributes?.["owner.access"],
      ),
    ).toEqual(["not_organization_member", "not_organization_member"]);
  });

  test("suggests no matter memory once the owner has left the matter", async () => {
    await testDb
      .delete(workspaceMembers)
      .where(eq(workspaceMembers.id, ids.memberA1wsA1));

    await runExtractor();

    expect(transcriptThreads()).toEqual([userThreadId]);
    const prompts = generateSpy.mock.calls.map(([options]) => options.prompt);
    expect(prompts.some((prompt) => prompt?.includes(MATTER_TRANSCRIPT))).toBe(
      false,
    );
    expect(await readSuggestions()).toEqual([
      {
        content: PREFERENCE,
        createdBy: ids.userA1,
        scope: "user",
        status: "suggested",
        userId: ids.userA1,
        workspaceId: null,
      },
    ]);
    const compactions = await readCompactions();
    expect(compactions.every((row) => row.memoryExtractedAt !== null)).toBe(
      true,
    );
    expect(
      accessLossWarnings().map(
        ([, attributes]) => attributes?.["owner.access"],
      ),
    ).toEqual(["matter_access_lost"]);
  });

  test("writes nothing when the owner leaves during the model call", async () => {
    generateSpy.mockImplementation(
      fakeExtraction(async () => {
        await testDb.delete(member).where(eq(member.id, ids.memberA1org));
      }),
    );

    await runExtractor();

    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(await readSuggestions()).toEqual([]);
    // Settled: the owner's access decides the outcome, so a retry would not
    // change it.
    const compactions = await readCompactions();
    expect(compactions.every((row) => row.memoryExtractedAt !== null)).toBe(
      true,
    );
    expect(
      accessLossWarnings().map(
        ([, attributes]) => attributes?.["owner.access"],
      ),
    ).toContain("not_organization_member");
  });

  test("sends nothing when the owner is removed after the run's first access check", async () => {
    // Thread RLS checks a thread outside any matter against the organization
    // id only, so the owner's handle alone would still read it. The settings
    // load runs after the first check and the transcript read, before the
    // send check.
    settingsSpy.mockImplementation(async () => {
      await testDb.delete(member).where(eq(member.id, ids.memberA1org));
      return Result.ok({
        orgAIConfig: null,
        promptCachingEnabled: false,
        managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
      });
    });

    await runExtractor();

    expect(settingsSpy).toHaveBeenCalled();
    expect(transcriptSpy).toHaveBeenCalled();
    expect(generateSpy).not.toHaveBeenCalled();
    expect(await readSuggestions()).toEqual([]);
  });

  test("a failure after a compaction is stamped leaves it to be offered again, and the retry writes its suggestions once", async () => {
    // The first suggestion row built fails, after the compaction's stamp and
    // before its inserts. From then on the run behaves as if its process had
    // died: no later write on the scheduler connection lands, so nothing can
    // undo a stamp that was already committed.
    let crashed = false;
    const crashingSchedulerDb = new Proxy(testDb, {
      get: (target, property, receiver) =>
        crashed && property === "update"
          ? () => {
              throw new Error("scheduler connection lost");
            }
          : (Reflect.get(target, property, receiver) as unknown),
    });
    dedupSpy.mockImplementationOnce(() => {
      crashed = true;
      throw new Error("injected suggestion build failure");
    });

    await runExtractor(crashingSchedulerDb);
    expect(crashed).toBe(true);

    const afterFailure = await readCompactions();
    expect(
      afterFailure.filter((row) => row.memoryExtractedAt === null),
    ).toHaveLength(1);
    const written = await readSuggestions();
    expect(written).toHaveLength(1);

    await runExtractor();

    const compactions = await readCompactions();
    expect(compactions.every((row) => row.memoryExtractedAt !== null)).toBe(
      true,
    );
    const suggestions = await readSuggestions();
    expect(suggestions).toHaveLength(2);
    expect(suggestions.map(({ content }) => content).toSorted()).toEqual(
      [MATTER_FACT, PREFERENCE].toSorted(),
    );

    // A third pass finds nothing left: each suggestion exists once.
    await runExtractor();
    expect(await readSuggestions()).toHaveLength(2);
  });

  test("threadStoredContentIsRawSql matches threadStoredContentSendModeOf over all combinations of the two columns", async () => {
    const validTarget: ChatLocalRunTarget = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    };
    const legacyTarget = asTestRaw<ChatLocalRunTarget>({
      kind: "local",
      harness: "retired-harness",
      model: "retired-model",
    });
    const cases = [false, true].flatMap((usedAnonymization) =>
      [null, validTarget, legacyTarget].map((chatLocalRunTarget) => ({
        id: createSafeId<"chatThread">(),
        usedAnonymization,
        chatLocalRunTarget,
      })),
    );
    const caseIds = cases.map(({ id }) => id);
    await testDb.insert(chatThreads).values(
      cases.map(({ id, usedAnonymization, chatLocalRunTarget }) => ({
        id,
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceId: null,
        title: "Send mode SQL parity",
        usedAnonymization,
        chatLocalRunTarget,
      })),
    );
    try {
      const matched = await testDb.execute<{ id: string }>(sql`
        SELECT thread.id
        FROM chat_threads AS thread
        WHERE thread.id IN (${sql.join(
          caseIds.map((id) => sql`${id}`),
          sql`, `,
        )})
          AND ${threadStoredContentIsRawSql()}
      `);
      const sqlIds = matched.rows.map(({ id }) => id).toSorted();
      const fnIds = cases
        .filter(
          (row) =>
            threadStoredContentSendModeOf(row) ===
            THREAD_STORED_CONTENT_SEND_MODE.raw,
        )
        .map(({ id }) => id)
        .toSorted();
      expect(sqlIds).toEqual(fnIds);
      expect(sqlIds).toHaveLength(1);
    } finally {
      await testDb.delete(chatThreads).where(inArray(chatThreads.id, caseIds));
    }
  });

  test("a chat moved from computer to cloud, summarized, and back to computer is not extracted or re-claimed until it returns to cloud", async () => {
    const computerTarget: ChatLocalRunTarget = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    };
    // Both summarized threads return to the member's computer before extraction.
    await testDb
      .update(chatThreads)
      .set({ chatLocalRunTarget: computerTarget })
      .where(inArray(chatThreads.id, [userThreadId, matterThreadId]));

    await runExtractor();
    expect(generateSpy).not.toHaveBeenCalled();
    expect(transcriptSpy).not.toHaveBeenCalled();
    expect(await readSuggestions()).toEqual([]);

    const readScheduled = async (organizationId: SafeId<"organization">) =>
      (
        await testDb
          .select({
            scheduledAt: organizationSettings.memoryExtractionScheduledAt,
          })
          .from(organizationSettings)
          .where(eq(organizationSettings.organizationId, organizationId))
          .limit(1)
      ).at(0)?.scheduledAt ?? null;
    // Queue settled to null so the computer-only org is not claimed again.
    expect(await readScheduled(ids.orgA)).toBeNull();

    await runExtractor();
    expect(generateSpy).not.toHaveBeenCalled();
    expect(transcriptSpy).not.toHaveBeenCalled();
    expect(await readScheduled(ids.orgA)).toBeNull();

    // Moving userThreadId back to the cloud wakes the org via the trigger
    // without touching scheduled_at manually; matterThreadId stays untouched.
    await testDb
      .update(chatThreads)
      .set({ chatLocalRunTarget: null })
      .where(eq(chatThreads.id, userThreadId));
    expect(await readScheduled(ids.orgA)).not.toBeNull();

    await runExtractor();
    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect((await readSuggestions()).map(({ content }) => content)).toEqual([
      PREFERENCE,
    ]);
    expect(await readScheduled(ids.orgA)).toBeNull();

    // A follow-up pass extracts nothing more.
    await runExtractor();
    expect(generateSpy).toHaveBeenCalledTimes(1);
  });

  test("cloud-return trigger ignores threads without pending summaries, approval-only changes, and other organizations", async () => {
    const computerTarget: ChatLocalRunTarget = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    };
    const readScheduled = async (organizationId: SafeId<"organization">) =>
      (
        await testDb
          .select({
            scheduledAt: organizationSettings.memoryExtractionScheduledAt,
          })
          .from(organizationSettings)
          .where(eq(organizationSettings.organizationId, organizationId))
          .limit(1)
      ).at(0)?.scheduledAt ?? null;

    // Move existing summarized threads to computer and drain orgA's queue.
    await testDb
      .update(chatThreads)
      .set({ chatLocalRunTarget: computerTarget })
      .where(inArray(chatThreads.id, [userThreadId, matterThreadId]));
    await runExtractor();
    expect(await readScheduled(ids.orgA)).toBeNull();

    // Enable memory extraction on orgB with a clear queue so we can verify
    // orgA's wake never touches orgB.
    const originalOrgBSettings = (
      await testDb
        .select()
        .from(organizationSettings)
        .where(eq(organizationSettings.organizationId, ids.orgB))
        .limit(1)
    ).at(0);
    if (!originalOrgBSettings) {
      panic("orgB settings missing from fixture");
    }
    const emptyThreadId = createSafeId<"chatThread">();
    try {
      await testDb
        .update(organizationSettings)
        .set({
          memoryExtractionEnabled: true,
          memoryExtractionEnabledAt: new Date(Date.UTC(2026, 0, 1)),
          memoryExtractionScheduledAt: null,
        })
        .where(eq(organizationSettings.organizationId, ids.orgB));

      // 1. A chat without a pending summary returning to cloud does not wake.
      await testDb.insert(chatThreads).values({
        id: emptyThreadId,
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceId: null,
        dataWorkspaceIds: [],
        contextMatterIds: [],
        title: "No compaction yet",
        chatLocalRunTarget: computerTarget,
      });
      await testDb
        .update(chatThreads)
        .set({ chatLocalRunTarget: null })
        .where(eq(chatThreads.id, emptyThreadId));
      expect(await readScheduled(ids.orgA)).toBeNull();

      // 2. Changing approvals only (both on computer target and cloud approvals)
      // does not wake the queue.
      await testDb
        .update(chatThreads)
        .set({
          chatLocalRunTarget: { ...computerTarget, approvals: "auto" },
        })
        .where(eq(chatThreads.id, userThreadId));
      expect(await readScheduled(ids.orgA)).toBeNull();

      await testDb
        .update(chatThreads)
        .set({ chatCloudApprovals: "auto" })
        .where(eq(chatThreads.id, userThreadId));
      expect(await readScheduled(ids.orgA)).toBeNull();

      // 3. Returning userThreadId to cloud wakes orgA and leaves orgB untouched.
      await testDb
        .update(chatThreads)
        .set({ chatLocalRunTarget: null })
        .where(eq(chatThreads.id, userThreadId));
      expect(await readScheduled(ids.orgA)).not.toBeNull();
      expect(await readScheduled(ids.orgB)).toBeNull();

      // 4. An anonymized chat returning to cloud does not wake the queue.
      await testDb
        .update(chatThreads)
        .set({ chatLocalRunTarget: computerTarget, usedAnonymization: true })
        .where(eq(chatThreads.id, matterThreadId));
      await testDb
        .update(organizationSettings)
        .set({ memoryExtractionScheduledAt: null })
        .where(eq(organizationSettings.organizationId, ids.orgA));
      await testDb
        .update(chatThreads)
        .set({ chatLocalRunTarget: null })
        .where(eq(chatThreads.id, matterThreadId));
      expect(await readScheduled(ids.orgA)).toBeNull();
    } finally {
      await testDb.delete(chatThreads).where(eq(chatThreads.id, emptyThreadId));
      await testDb
        .update(organizationSettings)
        .set({
          memoryExtractionEnabled: originalOrgBSettings.memoryExtractionEnabled,
          memoryExtractionEnabledAt:
            originalOrgBSettings.memoryExtractionEnabledAt,
          memoryExtractionScheduledAt:
            originalOrgBSettings.memoryExtractionScheduledAt,
        })
        .where(eq(organizationSettings.organizationId, ids.orgB));
    }
  });

  test("settlement past its lease leaves the due time, while settlement within its lease settles normally", async () => {
    const computerTarget: ChatLocalRunTarget = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    };
    const readScheduled = async () =>
      (
        await testDb
          .select({
            scheduledAt: organizationSettings.memoryExtractionScheduledAt,
          })
          .from(organizationSettings)
          .where(eq(organizationSettings.organizationId, ids.orgA))
          .limit(1)
      ).at(0)?.scheduledAt ?? null;

    // Move both threads to computer so EXISTS is false during settlement.
    await testDb
      .update(chatThreads)
      .set({ chatLocalRunTarget: computerTarget })
      .where(inArray(chatThreads.id, [userThreadId, matterThreadId]));

    const readDbClock = async () => {
      const result = await testDb.execute<{ now: Date | string }>(
        sql`SELECT pg_catalog.clock_timestamp() AS now`,
      );
      const value = result.rows.at(0)?.now;
      if (value === undefined) {
        return panic("clock_timestamp returned no row");
      }
      return value instanceof Date ? value : new Date(value);
    };

    const dbNow = await readDbClock();
    const expiredLease = new Date(dbNow.getTime() - 60_000);
    await testDb
      .update(organizationSettings)
      .set({ memoryExtractionScheduledAt: expiredLease })
      .where(eq(organizationSettings.organizationId, ids.orgA));

    await testDb.execute(
      buildSettleMemoryExtractionQueueQuery({
        leaseExpiresAt: expiredLease,
        now: dbNow,
        organizationIds: [ids.orgA],
      }),
    );
    expect((await readScheduled())?.getTime()).toBe(expiredLease.getTime());

    const activeLease = new Date(dbNow.getTime() + 60_000);
    await testDb
      .update(organizationSettings)
      .set({ memoryExtractionScheduledAt: activeLease })
      .where(eq(organizationSettings.organizationId, ids.orgA));

    await testDb.execute(
      buildSettleMemoryExtractionQueueQuery({
        leaseExpiresAt: activeLease,
        now: dbNow,
        organizationIds: [ids.orgA],
      }),
    );
    expect(await readScheduled()).toBeNull();
  });

  test("a cloud-return wakeup during a running pass survives settlement", async () => {
    const computerTarget: ChatLocalRunTarget = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    };
    const readScheduled = async () =>
      (
        await testDb
          .select({
            scheduledAt: organizationSettings.memoryExtractionScheduledAt,
          })
          .from(organizationSettings)
          .where(eq(organizationSettings.organizationId, ids.orgA))
          .limit(1)
      ).at(0)?.scheduledAt ?? null;

    // Keep matterThreadId on the computer when the pass begins; return it to
    // the cloud while userThreadId is being extracted (while the pass holds
    // its lease).
    await testDb
      .update(chatThreads)
      .set({ chatLocalRunTarget: computerTarget })
      .where(eq(chatThreads.id, matterThreadId));

    const baseFake = fakeExtraction();
    generateSpy.mockImplementationOnce(async (options) => {
      await testDb
        .update(chatThreads)
        .set({ chatLocalRunTarget: null })
        .where(eq(chatThreads.id, matterThreadId));
      return await baseFake(options);
    });

    await runExtractor();
    expect(generateSpy).toHaveBeenCalledTimes(1);
    // Settlement must not clear the wakeup triggered mid-pass.
    expect(await readScheduled()).not.toBeNull();

    // The next pass claims the survived wakeup and extracts matterThreadId.
    await runExtractor();
    expect(generateSpy).toHaveBeenCalledTimes(2);
    expect(await readScheduled()).toBeNull();
  });

  test("a cloud-return wakeup on an already-due queue still updates the settings row to preserve row-lock ordering", async () => {
    const computerTarget: ChatLocalRunTarget = {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    };
    const readRowState = async () => {
      const result = await testDb.execute<{
        ctid: string;
        scheduledAt: Date | string | null;
      }>(sql`
        SELECT
          ctid::text AS ctid,
          memory_extraction_scheduled_at AS "scheduledAt"
        FROM organization_settings
        WHERE organization_id = ${ids.orgA}
        LIMIT 1
      `);
      const row = result.rows.at(0);
      if (!row) {
        return panic("organization_settings row missing");
      }
      let scheduledAt: Date | null = null;
      if (row.scheduledAt instanceof Date) {
        scheduledAt = row.scheduledAt;
      } else if (row.scheduledAt !== null) {
        scheduledAt = new Date(row.scheduledAt);
      }
      return {
        ctid: row.ctid,
        scheduledAt,
      };
    };

    await testDb
      .update(chatThreads)
      .set({ chatLocalRunTarget: computerTarget })
      .where(eq(chatThreads.id, userThreadId));

    const before = await readRowState();
    expect(before.scheduledAt).not.toBeNull();

    await testDb
      .update(chatThreads)
      .set({ chatLocalRunTarget: null })
      .where(eq(chatThreads.id, userThreadId));

    const after = await readRowState();
    expect(after.scheduledAt?.getTime()).toBe(before.scheduledAt?.getTime());
    expect(after.ctid).not.toBe(before.ctid);
  });
});
