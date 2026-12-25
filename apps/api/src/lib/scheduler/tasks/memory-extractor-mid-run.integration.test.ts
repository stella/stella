import { panic, Result } from "better-result";
/**
 * What the extractor does when the chat it claimed changes while it runs: the
 * claim was right when it was made, and the text must still not leave, or not
 * be kept. An owner who loses access is `memory-extractor.integration.test.ts`.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  type Mock,
  mock,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import {
  aiMemories,
  chatMessages,
  chatThreadCompactions,
  chatThreads,
  organizationSettings,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import * as aiConfigLoader from "@/api/lib/ai-config-loader";
import { createSafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import { logger } from "@/api/lib/observability/logger";
import { createMemoryExtractorTask } from "@/api/lib/scheduler/tasks/memory-extractor";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import * as tanstackGenerate from "@/api/lib/tanstack-ai-generate";
import { seedActiveChatCompaction } from "@/api/tests/helpers/chat-compaction-checkpoint";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

type RlsFixture = Awaited<ReturnType<typeof getRlsFixture>>;

let testDb: RlsFixture["testDb"];
let ids: RlsFixture["ids"];
let extractMemories: ReturnType<typeof createMemoryExtractorTask>;
const state = createTestState({ file: import.meta.path, config: env });

const PREFERENCE = "Prefers memos in plain English.";
const threadId = createSafeId<"chatThread">();
const messageId = createSafeId<"chatMessage">();

const readUser = async () =>
  (
    await testDb
      .select({ emailVerified: user.emailVerified })
      .from(user)
      .where(eq(user.id, ids.userA1))
  ).at(0) ?? panic("The fixture has this user");
const readSettings = async () =>
  (
    await testDb
      .select({
        memoryExtractionEnabled: organizationSettings.memoryExtractionEnabled,
        memoryExtractionEnabledAt:
          organizationSettings.memoryExtractionEnabledAt,
        memoryExtractionScheduledAt:
          organizationSettings.memoryExtractionScheduledAt,
      })
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, ids.orgA))
  ).at(0) ?? panic("The fixture has these settings");

let originalUser: Awaited<ReturnType<typeof readUser>>;
let originalSettings: Awaited<ReturnType<typeof readSettings>>;

let settingsSpy: Mock<typeof aiConfigLoader.loadOrgAISettings>;
let generateSpy: Mock<typeof tanstackGenerate.generateTanStackObjectForTask>;

/** Runs after the transcript is read and before the send is decided. */
const beforeSend = (change: () => Promise<unknown>) => {
  settingsSpy.mockImplementation(async () => {
    await change();
    return Result.ok({
      orgAIConfig: null,
      promptCachingEnabled: false,
      managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
    });
  });
};

const whileModelAnswers = (change: () => Promise<unknown>) => {
  generateSpy.mockImplementation(
    asTestRaw<typeof tanstackGenerate.generateTanStackObjectForTask>(
      async () => {
        await change();
        return { candidates: [{ kind: "preference", content: PREFERENCE }] };
      },
    ),
  );
};

const nothing = async () => await Promise.resolve();

const runExtractor = async () => {
  await extractMemories(
    asTestRaw<SchedulerTaskContext>({
      db: testDb,
      logger,
      signal: new AbortController().signal,
    }),
  );
};

const suggestions = async () =>
  (
    await testDb
      .select({ content: aiMemories.content })
      .from(aiMemories)
      .where(eq(aiMemories.sourceMessageId, messageId))
  ).map(({ content }) => content);

// timeout: the first suite in a process starts PGlite and applies the whole schema.
state.beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  extractMemories = createMemoryExtractorTask({
    database: applicationRoleDatabase(testDb),
  });
  originalUser = await readUser();
  originalSettings = await readSettings();
}, 120_000);

beforeEach(async () => {
  settingsSpy = spyOn(aiConfigLoader, "loadOrgAISettings");
  generateSpy = spyOn(tanstackGenerate, "generateTanStackObjectForTask");
  beforeSend(nothing);
  whileModelAnswers(nothing);
  state.setConfig("FEATURE_AI_MEMORY", true);
  state.setConfig("API_FEATURE_ACCESS_GRANTS", {
    ...env.API_FEATURE_ACCESS_GRANTS,
    "ai-memory": [{ type: "organization", organizationId: ids.orgA }],
  });
  await testDb
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, ids.userA1));

  // Consent has to be older than the summary, whose time the database writes.
  const enabledAt = new Date("2026-01-01T00:00:00.000Z");
  await testDb
    .update(organizationSettings)
    .set({
      memoryExtractionEnabled: true,
      memoryExtractionEnabledAt: enabledAt,
      memoryExtractionScheduledAt: enabledAt,
    })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Memo style",
    workspaceId: null,
    dataWorkspaceIds: [],
  });
  await testDb.insert(chatMessages).values({
    id: messageId,
    threadId,
    userId: ids.userA1,
    workspaceId: null,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: "Always draft memos in plain English." }],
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
  await testDb
    .update(chatThreadCompactions)
    .set({
      memoryExtractionOrganizationId: ids.orgA,
      memoryExtractionConsentAt: enabledAt,
      memoryExtractionDataWorkspaceIds: [],
    })
    .where(eq(chatThreadCompactions.id, compactionId));
});

afterEach(async () => {
  mock.restore();
  await testDb
    .delete(aiMemories)
    .where(eq(aiMemories.sourceMessageId, messageId));
  await testDb
    .delete(chatThreadCompactions)
    .where(eq(chatThreadCompactions.threadId, threadId));
  await testDb.delete(chatMessages).where(eq(chatMessages.id, messageId));
  await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
  await testDb.update(user).set(originalUser).where(eq(user.id, ids.userA1));
  await testDb
    .update(organizationSettings)
    .set(originalSettings)
    .where(eq(organizationSettings.organizationId, ids.orgA));
});

afterAll(async () => {
  await releaseRlsFixture();
});

const switches: {
  name: string;
  change: Partial<typeof chatThreads.$inferInsert>;
}[] = [
  { name: "sent in anonymized mode", change: { usedAnonymization: true } },
  {
    name: "moved to the member's computer",
    change: {
      chatLocalRunTarget: {
        kind: "local",
        harness: "codex",
        model: "gpt-5-codex",
        approvals: "ask",
        reasoningEffort: null,
      },
    },
  },
];
test.each(switches)(
  "a chat $name after it was claimed is not sent to the model",
  async ({ change }) => {
    beforeSend(
      async () =>
        await testDb
          .update(chatThreads)
          .set(change)
          .where(eq(chatThreads.id, threadId)),
    );

    await runExtractor();

    expect(settingsSpy).toHaveBeenCalled();
    expect(generateSpy).not.toHaveBeenCalled();
    expect(await suggestions()).toEqual([]);
  },
);

test("a summary replaced while the model reads it suggests nothing", async () => {
  whileModelAnswers(
    async () =>
      await testDb
        .update(chatThreadCompactions)
        .set({ status: "stale" })
        .where(eq(chatThreadCompactions.threadId, threadId)),
  );

  await runExtractor();

  expect(generateSpy).toHaveBeenCalledTimes(1);
  expect(await suggestions()).toEqual([]);
});

test("a summary another run finished while the model reads it is not suggested a second time", async () => {
  const finishedAt = new Date("2026-01-02T00:00:00.000Z");
  whileModelAnswers(
    async () =>
      await testDb
        .update(chatThreadCompactions)
        .set({ memoryExtractedAt: finishedAt })
        .where(eq(chatThreadCompactions.threadId, threadId)),
  );

  await runExtractor();

  expect(generateSpy).toHaveBeenCalledTimes(1);
  expect(await suggestions()).toEqual([]);
  // The other run's stamp stands.
  expect(
    await testDb
      .select({ memoryExtractedAt: chatThreadCompactions.memoryExtractedAt })
      .from(chatThreadCompactions)
      .where(eq(chatThreadCompactions.threadId, threadId)),
  ).toEqual([{ memoryExtractedAt: finishedAt }]);
});

test("the same chat left alone suggests what the model found", async () => {
  await runExtractor();

  expect(await suggestions()).toEqual([PREFERENCE]);
});
