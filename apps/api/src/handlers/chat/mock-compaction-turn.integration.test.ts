import { panic } from "better-result";
import { afterAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { withTimeout } from "@stll/concurrency/with-timeout";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  agentSkills,
  chatMessages,
  chatThreads,
  chatTurns,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createMockTextAdapter } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import {
  chatMessageContentFromMessage,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import { planChatCompaction } from "@/api/handlers/chat/compaction";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resolveChatCompactionBudget } from "@/api/lib/chat/compaction-budget";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import {
  SKILL_SUMMARY_SECRET,
  skillSummaryMessage,
} from "@/api/tests/helpers/skill-summary-fixture";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";
import { withQueryLogger } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

const organizationAIConfig = {
  providers: [{ provider: "openai", apiKey: "mock-compaction-test-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-4o-mini" },
    fast: { provider: "openai", modelId: "gpt-4o-mini" },
    pdf: { provider: "openai", modelId: "gpt-4o-mini" },
    reasoning: { provider: "openai", modelId: "gpt-4o-mini" },
  },
  decision: null,
} satisfies OrgAIConfig;

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
const threadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
});

afterAll(async () => {
  if (threadIds.length > 0) {
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  }
  await releaseRlsFixture();
});

test("accepted matter scope is resolved once and filters historical skills before the model reads them", async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const skillId = toSafeId<"agentSkill">(Bun.randomUUIDv7());
  threadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Skill context before compaction",
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    dataWorkspaceIds: [ids.wsA1],
  });
  await testDb.insert(agentSkills).values({
    id: skillId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    scope: "private",
    origin: "authored",
    slug: `summary-${Bun.randomUUIDv7()}`,
    name: "Summary fixture",
    description: "Summary boundary fixture",
    body: SKILL_SUMMARY_SECRET,
    contentHash: "a".repeat(64),
    metadata: {},
    boundWorkspaceId: ids.wsA1,
  });
  const historical = skillSummaryMessage({
    id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    skillId,
  });
  await testDb.insert(chatMessages).values({
    id: historical.id,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    threadId,
    role: historical.role,
    content: chatMessageContentFromMessage(
      toPersistableChatMessage(historical),
    ),
  });
  const queries: string[] = [];
  const counted = withQueryLogger(testDb, {
    logQuery: (query) => {
      queries.push(query);
    },
  });
  const countedScoped = driverScopedDb(
    createScopedDb(counted, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const histories: string[] = [];
  const harness = createApprovalHarness({
    ids,
    organizationAIConfig,
    safeDb: toSafeDbMock(countedScoped),
    scopedDb: countedScoped,
    sources: { contextMatterIds: [ids.wsA2] },
    workspaceId: ids.wsA1,
    testDb,
    model: installScriptedProvider({
      testState,
      textAdapterFactory: (modelId) => {
        const adapter = createMockTextAdapter(modelId);
        return {
          ...adapter,
          async *chatStream(options) {
            histories.push(JSON.stringify(options.messages));
            yield* adapter.chatStream(options);
          },
        };
      },
    }),
  });
  try {
    const response = await harness.sendUnchecked(
      harness.sendContext({
        message: {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          role: "user",
          parts: [{ type: "text", content: "Continue in both matters" }],
        },
        runId: `run-${Bun.randomUUIDv7()}`,
        threadId,
      }),
    );
    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) {
      throw new TypeError("Expected the admitted chat response");
    }
    expect(response.ok).toBe(true);
    await response.text();
    expect(await harness.awaitSettledTurns(threadId)).toEqual([]);
    const history =
      histories.find((messages) => messages.includes("ORDINARY OUTCOME")) ??
      panic("The turn's model reads the stored history");
    expect(history).toContain("Skill unavailable in this conversation scope.");
    expect(histories.join("\n")).not.toContain(SKILL_SUMMARY_SECRET);
    expect(
      queries.filter((query) =>
        /^select (?:"workspaces"\.)?"client_id", (?:"workspaces"\.)?"id" from "workspaces"/u.test(
          query,
        ),
      ),
    ).toHaveLength(1);
    const stored = await testDb
      .select({ content: chatMessages.content })
      .from(chatMessages)
      .where(eq(chatMessages.id, historical.id));
    expect(JSON.stringify(stored)).toContain(SKILL_SUMMARY_SECRET);
  } finally {
    await harness.close();
    await testDb.delete(agentSkills).where(eq(agentSkills.id, skillId));
  }
});

test.each(["completed", "failed"] as const)(
  "a second mock turn compacts inside its stream and settles after a %s summary",
  async (summary) => {
    let summaries = 0;
    let modelStepSummaries = 0;
    const harness = createApprovalHarness({
      ids,
      organizationAIConfig,
      safeDb,
      scopedDb,
      testDb,
      model: installScriptedProvider({
        testState,
        textAdapterFactory: (modelId) => {
          const adapter = createMockTextAdapter(modelId);
          return {
            ...adapter,
            async *chatStream(options) {
              if (
                JSON.stringify(options.messages).includes(
                  "Compact the earlier model-step transcript below.",
                )
              ) {
                modelStepSummaries += 1;
                if (summary === "failed") {
                  throw new TypeError("The summary did not arrive");
                }
              }
              if (
                JSON.stringify(options.messages).includes(
                  "Compact the earlier conversation transcript below.",
                )
              ) {
                summaries += 1;
              }
              yield* adapter.chatStream(options);
            },
          };
        },
      }),
    });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    threadIds.push(threadId);
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      title: "Compaction turns",
      userId: ids.userA1,
      workspaceId: null,
    });
    const budget = resolveChatCompactionBudget({
      orgAIConfig: organizationAIConfig,
      organizationId: ids.orgA,
      modelTier: MANAGED_MODEL_TIER.standard,
    });
    const message = (turn: number) => ({
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      role: "user" as const,
      parts: [
        {
          type: "text" as const,
          content: `Journey turn ${String(turn)}. ${"Clause ".repeat(25_000)}`,
        },
      ],
    });
    const first = message(1);
    const second = message(2);
    expect(planChatCompaction({ messages: [first], ...budget }).type).toBe(
      "none",
    );
    expect(
      planChatCompaction({ messages: [first, second], ...budget }).type,
    ).toBe("compact");
    try {
      for (const posted of [first, second]) {
        const response = await withTimeout(
          async () =>
            await harness.sendUnchecked(
              harness.sendContext({
                message: posted,
                runId: `run-${Bun.randomUUIDv7()}`,
                threadId,
              }),
            ),
          { label: "mock chat response", timeoutMs: 35_000 },
        );
        expect(response).toBeInstanceOf(Response);
        if (!(response instanceof Response)) {
          return;
        }
        expect(response.ok).toBe(true);
        const body = await withTimeout(async () => await response.text(), {
          label: "mock chat stream completion",
          timeoutMs: 35_000,
        });
        expect(body).toContain("RUN_FINISHED");
        expect(await harness.awaitSettledTurns(threadId)).toEqual([]);
      }
      // The response is open before the summary starts.
      expect(summaries).toBe(0);
      expect(modelStepSummaries).toBeGreaterThan(0);
      const turns = await testDb
        .select({ status: chatTurns.status })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId));
      expect(turns).toEqual([{ status: "completed" }, { status: "completed" }]);
      const assistants = (await harness.readThreadMessages(threadId)).filter(
        ({ role }) => role === "assistant",
      );
      expect(assistants).toHaveLength(2);
      const notice = assistants.at(-1)?.metadata?.contextNotice;
      if (summary === "failed") {
        expect(notice).toEqual({ type: "history-trimmed" });
      } else {
        expect(notice).toBeUndefined();
      }
    } finally {
      await harness.close();
    }
  },
);

test("a turn's steps keep the history that its model's own budget keeps", async () => {
  const modelId = "gpt-6-luna";
  const largeWindowConfig = {
    ...organizationAIConfig,
    overrideModels: {
      ...organizationAIConfig.overrideModels,
      chat: { provider: "openai", modelId },
    },
  } satisfies OrgAIConfig;
  const budget = resolveChatCompactionBudget({
    orgAIConfig: largeWindowConfig,
    organizationId: ids.orgA,
    modelTier: MANAGED_MODEL_TIER.standard,
  });
  const message = (turn: number) => ({
    id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    role: "user" as const,
    parts: [
      {
        type: "text" as const,
        content: `Journey turn ${String(turn)}. ${"Clause ".repeat(25_000)}`,
      },
    ],
  });
  const posted = [message(1), message(2)];
  // Over the smallest budget, under this model's.
  expect(planChatCompaction({ messages: posted }).type).toBe("compact");
  expect(planChatCompaction({ messages: posted, ...budget }).type).toBe("none");

  let summaries = 0;
  const harness = createApprovalHarness({
    ids,
    organizationAIConfig: largeWindowConfig,
    safeDb,
    scopedDb,
    testDb,
    model: installScriptedProvider({
      testState,
      textAdapterFactory: (id) => {
        const adapter = createMockTextAdapter(id);
        return {
          ...adapter,
          async *chatStream(options) {
            if (
              JSON.stringify(options.messages).includes("Compact the earlier")
            ) {
              summaries += 1;
            }
            yield* adapter.chatStream(options);
          },
        };
      },
    }),
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  threadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Large window turns",
    userId: ids.userA1,
    workspaceId: null,
  });
  try {
    for (const turn of posted) {
      const response = await harness.sendUnchecked(
        harness.sendContext({
          message: turn,
          runId: `run-${Bun.randomUUIDv7()}`,
          threadId,
        }),
      );
      expect(response).toBeInstanceOf(Response);
      if (!(response instanceof Response)) {
        return;
      }
      expect(await response.text()).toContain("RUN_FINISHED");
      expect(await harness.awaitSettledTurns(threadId)).toEqual([]);
    }
    expect(summaries).toBe(0);
  } finally {
    await harness.close();
  }
});

test("a consult compacts its history before its participants read it", async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  threadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Consult",
    userId: ids.userA1,
    workspaceId: null,
  });
  let compactions = 0;
  const harness = createApprovalHarness({
    ids,
    organizationAIConfig,
    safeDb,
    scopedDb,
    testDb,
    model: installScriptedProvider({
      testState,
      textAdapterFactory: createMockTextAdapter,
    }),
    compactMessages: async ({ messages }) => {
      compactions += 1;
      return await Promise.resolve({ messages, notice: null });
    },
  });
  const worker = {
    kind: "cloud",
    provider: "openai",
    modelId: "gpt-6-luna",
  } as const;
  try {
    for (const consult of [undefined, { workers: [worker, worker] }]) {
      const response = await harness.sendUnchecked(
        harness.sendContext({
          ...(consult === undefined ? {} : { consult }),
          message: {
            id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            role: "user",
            parts: [{ type: "text", content: "Compare the two clauses" }],
          },
          runId: `run-${Bun.randomUUIDv7()}`,
          threadId,
        }),
      );
      expect(response).toBeInstanceOf(Response);
      if (response instanceof Response) {
        await response.text();
      }
      expect(await harness.awaitSettledTurns(threadId)).toEqual([]);
      expect(compactions).toBe(consult === undefined ? 0 : 1);
    }
  } finally {
    await harness.close();
  }
});
