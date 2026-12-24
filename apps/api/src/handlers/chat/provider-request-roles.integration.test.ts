import { runAgentStream } from "@tanstack/ai";
import type { ModelMessage } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { ModelTask } from "@stll/ai-catalog";
import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_TOOL_POLICY_KIND } from "@stll/api-contract";
import { BROWSER_CONTROL_TOOL_NAME } from "@stll/api-contract/browser-control";
import { CHAT_PROMPT_IMPROVEMENT_STRATEGIES } from "@stll/api-contract/chat-prompt-improvement";
import type { SkillBlindTestPoint } from "@stll/api-contract/skill-blind-test";
import { repoRelativePath } from "@stll/portable-path";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatMessages, chatThreads } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { createBrowseWebAgent } from "@/api/handlers/chat/browse-web-agent";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createChatTurnBudget } from "@/api/handlers/chat/chat-turn-budget";
import {
  compactChatMessagesForModel,
  compactModelMessagesForModel,
} from "@/api/handlers/chat/compaction";
import { generateThreadTitle } from "@/api/handlers/chat/generate-thread-title";
import { createGetSuggestedPrompts } from "@/api/handlers/chat/get-suggested-prompts";
import { createImprovePrompt } from "@/api/handlers/chat/improve-prompt";
import { runSubagent } from "@/api/handlers/chat/subagent-runner";
import { createSuggestThreadTitle } from "@/api/handlers/chat/suggest-thread-title";
import { createChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import { generateThreadRecapText } from "@/api/handlers/chat/thread-recap";
import { createBrowserControlTool } from "@/api/handlers/chat/tools/browser-control-tool";
import { applyChatToolPolicy } from "@/api/handlers/chat/tools/tool-policy";
import { admitChatSideModels } from "@/api/handlers/chat/turn-place";
import type { ChatMessage } from "@/api/handlers/chat/types";
import createSkillComment from "@/api/handlers/skills/comments/create";
import generateSkillDraft from "@/api/handlers/skills/drafts/generate";
import draftSkillFromChat from "@/api/handlers/skills/from-chat/draft";
import createProposalFromComments from "@/api/handlers/skills/proposals/from-comments/create";
import suggestSkillImprovements from "@/api/handlers/skills/proposals/suggest-improvements/create";
import createSkillResource from "@/api/handlers/skills/resources/create";
import rewriteSkillResource from "@/api/handlers/skills/resources/rewrite";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runChatThreadCompaction } from "@/api/lib/chat/thread-compaction";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedSkillBlindTestId } from "@/api/lib/safe-id-boundaries";
import type { FrozenSkill } from "@/api/lib/skill-blind-tests/contract";
import {
  answerBlind,
  explainMisses,
  listOutcomePoints,
  matchAnswers,
  settleAnswerModel,
} from "@/api/lib/skill-blind-tests/model";
import type { BlindTestModelDeps } from "@/api/lib/skill-blind-tests/model";
import { resolveTanStackTextModel } from "@/api/lib/tanstack-ai-generate";
import {
  insertTestSkill,
  latestTestSkillRevisionId,
  skillBase,
} from "@/api/tests/helpers/agent-skill-db";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { cloudOnlyCompletionDeps } from "@/api/tests/helpers/cloud-completion-deps";
import {
  createTestHandlerContext,
  createTestOrgAISettingsGetter,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  testModelAdmission,
  testOrganizationStateDb,
} from "@/api/tests/helpers/model-dispatch-admission";
import {
  CACHING_SETTINGS,
  endpointKey,
  enumerateEndpoints,
  modelOf,
  SEND_MODES,
} from "@/api/tests/helpers/provider-request-matrix";
import type {
  CachingSetting,
  ModelEndpoint,
  SendMode,
} from "@/api/tests/helpers/provider-request-matrix";
import { findProviderRuleViolations } from "@/api/tests/helpers/provider-request-schema";
import {
  cassetteFor,
  loadProviderWireCassettes,
  WIRE_TOOL_NAME,
} from "@/api/tests/helpers/provider-wire-cassette";
import {
  wireOrgAIConfig,
  wireTool,
} from "@/api/tests/helpers/provider-wire-contract";
import { registerProviderWireReplay } from "@/api/tests/helpers/provider-wire-replay";
import type {
  ProviderWireReplay,
  ReplayedRequest,
} from "@/api/tests/helpers/provider-wire-replay";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  applicationRoleDatabase,
  driverScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// The cloud answers: these tests drive what a call site sends to it.
const getSuggestedPrompts = createGetSuggestedPrompts(cloudOnlyCompletionDeps);
const improvePrompt = createImprovePrompt(cloudOnlyCompletionDeps);

const testState = createTestState({ file: import.meta.path, config: env });

// Every provider request the chat surface builds besides the chat turn
// (`provider-request-schemas-shard.ts`), each through the
// production function that builds it, with the organization's real adapter
// and a `fetch` that captures the request and answers from a recorded
// response. No request leaves the process.
//
// What is guaranteed:
// - Every request builder of the chat surface is in `TASK_REQUESTS`, keyed by
//   a union: a source scan fails when a file calls a model helper and is
//   neither listed here nor named as outside the chat surface.
// - Every combination of builder, provider and model, caching setting (where
//   the builder takes one) and send mode (where it crosses the third-party
//   boundary) is enumerated, and every one runs (a few seconds in all). No
//   builder here takes the thread's reasoning effort.
// - Every request those builders send holds to the provider's published
//   request schema and documented rules.
//
// What is not: the answers (a structured-output request gets a recorded text
// stream, so its call fails after the request is captured), and anything the
// provider refuses that its schema and documentation do not state.

const cassettes = loadProviderWireCassettes();

let testDb: TestDatabase;
let ids: TestIds;
let replay: ProviderWireReplay;

const seededThreadIds: SafeId<"chatThread">[] = [];

registerProviderWireReplay({
  onInstall: (active) => {
    replay = active;
  },
});

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;

  testState.setConfig("USE_MOCK_AI", false);

  testState.setEnv(
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    "https://bedrock-runtime.us-east-1.amazonaws.com.cassette.invalid",
  );
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const safeDbOf = (): SafeDb =>
  asTestRaw<SafeDb>(
    createSafeDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );

/** What one run of a builder is handed. */
type TaskRun = {
  caching: boolean;
  orgAIConfig: OrgAIConfig;
  sendMode: SendMode;
};

/** The third-party boundary a turn of `run`'s send mode crosses. */
const boundaryOf = (run: TaskRun) =>
  createChatThirdPartyBoundary({
    anonymizationScopeId: Bun.randomUUIDv7(),
    organizationId: ids.orgA,
    scopedDb: driverScopedDb(
      createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
    ),
    sendMode: run.sendMode,
    threadRestorations: [],
  });

/** A handler context for the organization's owner. */
const handlerContext = (
  run: TaskRun,
  fields: {
    body?: unknown;
    params?: unknown;
    query?: unknown;
    /** For a builder that anonymizes through the organization's catalogs. */
    scopedDb?: ScopedDb;
  },
) =>
  createTestHandlerContext({
    scopedDb: NO_DB,
    audit: auditRecorderDouble(),
    ...fields,
    memberRole: sessionMemberRole("owner"),
    orgAIConfig: run.orgAIConfig,
    orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
    managedAIResidency: "eu" as const,
    promptCachingEnabled: run.caching,
    request: new Request("http://localhost/v1/chat"),
    safeDb: safeDbOf(),
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
  });

const TRANSCRIPT = [
  "Draft a mutual NDA for Acme and Globex.",
  "Here is a mutual NDA with a two-year term.",
  "Shorten the term to one year.",
  "Done: the term is now one year.",
] as const;

const chatMessagesOf = (texts: readonly string[]): ChatMessage[] =>
  texts.map((text, index) => ({
    id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    parts: [{ content: text, type: "text" }],
    role: index % 2 === 0 ? "user" : "assistant",
  }));

/** A thread of `TRANSCRIPT`, as the send path stores one. */
const seedThread = async (): Promise<SafeId<"chatThread">> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "New chat",
    userId: ids.userA1,
  });
  await testDb.insert(chatMessages).values(
    TRANSCRIPT.map((text, index) => ({
      content: toPersistedChatMessageContentV3({
        data: [{ content: text, type: "text" }],
      }),
      createdAt: new Date(Date.parse("2026-08-03T12:00:00.000Z") + index),
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      threadId,
      userId: ids.userA1,
    })),
  );
  return threadId;
};

const noAudit = async () => await Promise.resolve();

/** A skill of the organization's owner, with its first revision. */
const seedSkill = async () => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
  });
  return {
    revisionId: await latestTestSkillRevisionId(testDb, skillId),
    skillId,
  };
};

const BLIND_TEST_SKILL: FrozenSkill = {
  id: toSafeId<"agentSkill">(Bun.randomUUIDv7()),
  name: "lease-review",
  description: "Reviews the end of a lease.",
  files: [
    { path: "SKILL.md", content: "Read references/term.md first." },
    { path: "references/term.md", content: "State the date the lease ends." },
  ],
};

const BLIND_TEST_POINT = {
  id: "p1",
  kind: "conclusion",
  text: "The lease ended on 30 June.",
  quote: null,
} as const satisfies SkillBlindTestPoint;

/** A test's run, whose token ceiling allows every call. */
const blindTestDeps = (run: TaskRun): BlindTestModelDeps => ({
  abortSignal: AbortSignal.timeout(TASK_REQUEST_TIMEOUT_MS),
  actor: createRootRunActor(
    {
      organizationId: ids.orgA,
      runId: Bun.randomUUIDv7(),
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    },
    brandPersistedSkillBlindTestId,
    applicationRoleDatabase(testDb),
  ),
  admission: testModelAdmission(ids.orgA, "skill-blind-tests.background"),
  managedAIResidency: "eu",
  mayContinue: async () => await Promise.resolve(Result.ok()),
  orgAIConfig: run.orgAIConfig,
  reserveTokens: async () => await Promise.resolve(Result.ok()),
  resolveTextModel: resolveTanStackTextModel,
  settleTokens: async () => await Promise.resolve(),
});

/**
 * Every request builder of the chat surface other than the chat turn, keyed
 * by name: the file that builds it, its model task, which request settings
 * it reads, and how to run it through production code.
 */
const TASK_REQUESTS = {
  "thread-title": {
    file: "handlers/chat/generate-thread-title.ts",
    task: "short-text",
    settings: { caching: true, sendMode: false },
    run: async (run) => {
      const threadId = await seedThread();
      const [first, second] = chatMessagesOf(TRANSCRIPT);
      const user = first ?? panic("The transcript opens with a user message");
      const assistant = second ?? panic("The transcript answers it");
      await generateThreadTitle({
        flushSearchRepairs: async () => await Promise.resolve(),
        initialTitle: "New chat",
        messages: [user, assistant],
        organizationId: ids.orgA,
        recordAuditEvent: noAudit,
        safeDb: safeDbOf(),
        sideModels: await admitChatSideModels({
          organizationId: ids.orgA,
          safeDb: safeDbOf(),
          settings: await createTestOrgAISettingsGetter({
            orgAIConfig: run.orgAIConfig,
            promptCachingEnabled: run.caching,
          })(),
          thread: { chatModel: null, chatReasoningEffort: null },
          userId: ids.userA1,
        }),
        organizationStateDb: testOrganizationStateDb,
        threadId,
        threadWorkspaceId: null,
        userId: ids.userA1,
      });
    },
  },
  "suggested-title": {
    file: "handlers/chat/suggest-thread-title.ts",
    task: "short-text",
    settings: { caching: true, sendMode: false },
    run: async (run) => {
      const handler = createSuggestThreadTitle();
      await handler.handler(
        asTestRaw<Parameters<typeof handler.handler>[0]>(
          handlerContext(run, {
            params: { threadId: await seedThread() },
            query: {},
          }),
        ),
      );
    },
  },
  "follow-up-suggestions": {
    file: "handlers/chat/get-suggested-prompts.ts",
    task: "short-text",
    settings: { caching: true, sendMode: false },
    run: async (run) => {
      await getSuggestedPrompts.handler(
        asTestRaw<Parameters<typeof getSuggestedPrompts.handler>[0]>(
          handlerContext(run, {
            params: { threadId: await seedThread() },
            query: {},
          }),
        ),
      );
    },
  },
  "thread-recap": {
    file: "handlers/chat/thread-recap.ts",
    task: "short-text",
    settings: { caching: true, sendMode: false },
    run: async (run) => {
      await generateThreadRecapText({
        completion: cloudOnlyCompletionDeps(),
        messages: chatMessagesOf(TRANSCRIPT),
        organizationId: ids.orgA,
        admission: testModelAdmission(ids.orgA),
        orgAIConfig: run.orgAIConfig,
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
        storedChat: "raw",
        managedAIResidency: "eu" as const,
        promptCachingEnabled: run.caching,
        threadId: await seedThread(),
        workspaceId: null,
      });
    },
  },
  "improve-prompt": {
    file: "handlers/chat/improve-prompt.ts",
    task: "short-text",
    settings: { caching: true, sendMode: true },
    run: async (run) => {
      for (const strategy of CHAT_PROMPT_IMPROVEMENT_STRATEGIES) {
        await improvePrompt.handler(
          asTestRaw<Parameters<typeof improvePrompt.handler>[0]>(
            handlerContext(run, {
              body: {
                prompt: "Draft an NDA for Acme",
                sendMode: run.sendMode,
                strategy,
              },
            }),
          ),
        );
      }
    },
  },
  "pre-stream-compaction": {
    file: "handlers/chat/compaction.ts",
    task: "chat",
    settings: { caching: false, sendMode: true },
    run: async (run) => {
      await compactChatMessagesForModel({
        abortSignal: AbortSignal.timeout(TASK_REQUEST_TIMEOUT_MS),
        boundary: boundaryOf(run),
        messages: chatMessagesOf(TRANSCRIPT),
        organizationId: ids.orgA,
        admission: testModelAdmission(ids.orgA),
        orgAIConfig: run.orgAIConfig,
        managedAIResidency: "eu" as const,
        preserveTokens: 1,
        tenantWorkspaceIds: [],
        triggerTokens: 1,
      });
    },
  },
  "step-compaction": {
    file: "handlers/chat/compaction.ts",
    task: "chat",
    settings: { caching: false, sendMode: false },
    run: async (run) => {
      await compactModelMessagesForModel({
        abortSignal: AbortSignal.timeout(TASK_REQUEST_TIMEOUT_MS),
        messages: TRANSCRIPT.map((content, index): ModelMessage => ({
          content,
          role: index % 2 === 0 ? "user" : "assistant",
        })),
        organizationId: ids.orgA,
        admission: testModelAdmission(ids.orgA),
        orgAIConfig: run.orgAIConfig,
        managedAIResidency: "eu" as const,
        preserveTokens: 1,
        task: "chat",
        tenantWorkspaceIds: [],
        triggerTokens: 1,
      });
    },
  },
  "thread-compaction": {
    file: "lib/chat/thread-compaction.ts",
    task: "chat",
    settings: { caching: false, sendMode: false },
    run: async (run) => {
      await runChatThreadCompaction({
        abortSignal: AbortSignal.timeout(TASK_REQUEST_TIMEOUT_MS),
        orgAIConfig: run.orgAIConfig,
        managedAIResidency: "eu" as const,
        organizationId: ids.orgA,
        admission: testModelAdmission(ids.orgA),
        preserveTokens: 1,
        safeDb: safeDbOf(),
        threadId: await seedThread(),
        triggerTokens: 1,
        userId: ids.userA1,
        withStoredContentEgress: async ({ work }) => Result.ok(await work()),
      });
    },
  },
  subagent: {
    file: "handlers/chat/subagent-runner.ts",
    task: "short-text",
    settings: { caching: false, sendMode: true },
    run: async (run) => {
      await runSubagent({
        abortSignal: AbortSignal.timeout(TASK_REQUEST_TIMEOUT_MS),
        delegationDepth: 1,
        maxSteps: 4,
        messages: chatMessagesOf(["Find the termination clause."]),
        metering: {
          feature: "subagent",
          safeDb: safeDbOf(),
          serviceTier: "standard",
          sessionId: Bun.randomUUIDv7(),
          traceId: Bun.randomUUIDv7(),
          userId: ids.userA1,
          workspaceId: null,
        },
        organizationId: ids.orgA,
        admission: testModelAdmission(ids.orgA),
        orgAIConfig: run.orgAIConfig,
        managedAIResidency: "eu" as const,
        task: "short-text",
        systemSafe: "Answer briefly.",
        systemUntrusted: "Return the clause text.",
        tenantWorkspaceIds: [],
        thirdPartyBoundary: boundaryOf(run),
        tools: {
          [WIRE_TOOL_NAME]: applyChatToolPolicy(
            wireTool().server(
              async ({ name }) => await Promise.resolve({ deleted: name }),
            ),
            CHAT_TOOL_POLICY_KIND.internal,
          ),
        },
      });
    },
  },
  // The browsing sub-agent's child, on the `browse` role (its task is
  // `short-text`): the main turn hands it a task and it answers from it.
  browse: {
    file: "handlers/chat/browse-web-agent.ts",
    task: "short-text",
    settings: { caching: false, sendMode: true },
    run: async (run) => {
      const agent = createBrowseWebAgent({
        admission: testModelAdmission(ids.orgA),
        browserTool: applyChatToolPolicy(
          createBrowserControlTool()[BROWSER_CONTROL_TOOL_NAME],
          CHAT_TOOL_POLICY_KIND.external,
        ),
        feature: "chat.stream",
        managedAIResidency: "eu" as const,
        organizationId: ids.orgA,
        orgAIConfig: run.orgAIConfig,
        safeDb: safeDbOf(),
        suspendedRuns: new Map(),
        tenantWorkspaceIds: [],
        thirdPartyBoundary: boundaryOf(run),
        threadId: toSafeId<"chatThread">(Bun.randomUUIDv7()),
        turnBudget: createChatTurnBudget({ owningMessage: undefined })
          .childMiddleware,
        usageLane: undefined,
        userId: ids.userA1,
        workspaceId: null,
      });
      const subagentRunId = Bun.randomUUIDv7();
      // Run as the SDK spawns a child: it builds the run's context.
      for await (const _chunk of runAgentStream(agent, {
        input: { task: "Find the termination clause on example.cz." },
        messages: [],
        parentRunId: "parent-run",
        runId: `parent-run:${subagentRunId}`,
        subagentRunId,
        threadId: "browse-thread",
      })) {
        // Drained: the requests it sent are what the test reads.
      }
    },
  },
  "skill-draft": {
    file: "handlers/skills/drafts/generate.ts",
    task: "short-text",
    settings: { caching: true, sendMode: false },
    run: async (run) => {
      await generateSkillDraft.handler(
        asTestRaw<Parameters<typeof generateSkillDraft.handler>[0]>(
          handlerContext(run, {
            body: { intent: "Review an NDA against our playbook." },
          }),
        ),
      );
    },
  },
  "skill-from-chat": {
    file: "handlers/skills/from-chat/draft.ts",
    task: "short-text",
    settings: { caching: true, sendMode: false },
    run: async (run) => {
      await draftSkillFromChat.handler(
        asTestRaw<Parameters<typeof draftSkillFromChat.handler>[0]>(
          handlerContext(run, {
            body: { threadId: await seedThread() },
            scopedDb: driverScopedDb(
              createScopedDb(
                testDb,
                [ids.wsA1, ids.wsA2],
                ids.orgA,
                ids.userA1,
              ),
            ),
          }),
        ),
      );
    },
  },
  "skill-suggest-improvements": {
    file: "handlers/skills/proposals/suggest-improvements/create.ts",
    task: "short-text",
    settings: { caching: true, sendMode: false },
    run: async (run) => {
      const { skillId } = await seedSkill();
      await suggestSkillImprovements.handler(
        asTestRaw<Parameters<typeof suggestSkillImprovements.handler>[0]>(
          handlerContext(run, {
            body: {},
            params: { skillId },
          }),
        ),
      );
    },
  },
  "skill-proposal": {
    file: "handlers/skills/proposals/from-comments/create.ts",
    task: "short-text",
    settings: { caching: true, sendMode: false },
    run: async (run) => {
      const { revisionId, skillId } = await seedSkill();
      await createSkillComment.handler(
        asTestRaw<Parameters<typeof createSkillComment.handler>[0]>(
          handlerContext(run, {
            body: {
              body: "Name the playbook.",
              rangeEnd: 6,
              rangeStart: 0,
              revisionId,
            },
            params: { skillId },
          }),
        ),
      );
      await createProposalFromComments.handler(
        asTestRaw<Parameters<typeof createProposalFromComments.handler>[0]>(
          handlerContext(run, { body: {}, params: { skillId } }),
        ),
      );
    },
  },
  "skill-resource-rewrite": {
    file: "handlers/skills/resources/rewrite.ts",
    task: "short-text",
    settings: { caching: true, sendMode: false },
    run: async (run) => {
      const { skillId } = await seedSkill();
      await createSkillResource.handler(
        asTestRaw<Parameters<typeof createSkillResource.handler>[0]>(
          handlerContext(run, {
            body: {
              expectedUpdatedAt: await skillBase(testDb, skillId),
              content: "Check the term.",
              path: "notes.md",
            },
            params: { skillId },
          }),
        ),
      );
      await rewriteSkillResource.handler(
        asTestRaw<Parameters<typeof rewriteSkillResource.handler>[0]>(
          handlerContext(run, {
            body: { path: "notes.md", prompt: "Make it a checklist." },
            params: { skillId },
          }),
        ),
      );
    },
  },
  // Both answers of a test, then the three requests that compare them.
  "skill-blind-test": {
    file: "lib/skill-blind-tests/model.ts",
    task: "chat",
    settings: { caching: false, sendMode: false },
    run: async (run) => {
      const deps = blindTestDeps(run);
      const model = (await settleAnswerModel(null, deps)).unwrap(
        "The organization's model answers a test",
      );
      const documents = ["The lease ends on 30 June."];
      const answer = { text: "The lease ends in June.", filesOpened: [] };
      await answerBlind({ documents, skill: null }, model, deps);
      await answerBlind({ documents, skill: BLIND_TEST_SKILL }, model, deps);
      await listOutcomePoints("The lease ended on 30 June.", deps);
      await matchAnswers(
        {
          outcome: "The lease ended on 30 June.",
          plainAnswer: answer,
          points: [BLIND_TEST_POINT],
          random: () => 0,
          skillAnswer: answer,
        },
        deps,
      );
      await explainMisses(
        {
          comparison: {
            extras: [],
            results: [
              {
                cause: null,
                point: BLIND_TEST_POINT,
                withSkill: { quote: null, verdict: "missed" },
                withoutSkill: { quote: null, verdict: "missed" },
              },
            ],
          },
          documents,
          skill: BLIND_TEST_SKILL,
          skillAnswer: answer,
        },
        deps,
      );
    },
  },
} as const satisfies Record<
  string,
  {
    file: string;
    task: ModelTask;
    run: (run: TaskRun) => Promise<void>;
    settings: { caching: boolean; sendMode: boolean };
  }
>;

type TaskRequestName = keyof typeof TASK_REQUESTS;

/**
 * Every model task, by what builds its requests on the chat surface. A role
 * no chat-surface builder uses is never sent from it.
 */
const MODEL_TASK_COVERAGE = {
  chat: {
    covered:
      "The chat turn, the compaction summaries and the blind tests of a skill.",
  },
  "short-text": {
    covered:
      "Titles, suggestions, recaps, subagents, browsing (the browse role inherits it) and skills.",
  },
  analysis: { neverSent: "No chat-surface builder uses analysis." },
  classify: { neverSent: "No chat-surface builder uses classify." },
  "search-expand": {
    neverSent: "No chat-surface builder uses search expansion.",
  },
  pdf: {
    neverSent:
      "No chat-surface builder uses it; document reviews and workflows do.",
  },
  reasoning: { covered: "The chat attempt's fallback (the chat test)." },
} as const satisfies Record<
  ModelTask,
  { covered: string } | { neverSent: string }
>;

/** The roles the chat turn test's attempts run on (`ChatAttemptRole`). */
const CHAT_ATTEMPT_ROLES: readonly ModelTask[] = ["chat", "reasoning"];
const ROLE_REQUEST_NAMES = Object.keys(TASK_REQUESTS).filter(
  (name): name is TaskRequestName => name in TASK_REQUESTS,
);

/**
 * Files that call a model helper and are not part of the chat surface, each
 * with the feature they serve. A file that calls one and is in neither list
 * fails the scan below.
 */
const OUTSIDE_THE_CHAT_SURFACE: Readonly<Record<string, string>> = {
  "handlers/ai/email-generation.ts": "Outlook add-in email summary and reply",
  "handlers/ai-autocomplete/stream.ts": "editor autocomplete",
  "handlers/case-law/analysis/generate.ts": "case-law analysis",
  "handlers/case-law/analysis/significance-run.ts": "case-law analysis",
  "handlers/case-law/decisions/search-expand.ts": "case-law search",
  "handlers/case-law/decisions/search-refine.ts": "case-law search",
  "handlers/clauses/rewrite.ts": "clause library",
  "handlers/contacts/extract-procuracao.ts": "contacts",
  "handlers/document-reviews/reference-positions.ts": "document review",
  "handlers/entities/placements/suggest.ts": "entity placement",
  "handlers/playbooks/derive-ask.ts": "playbooks",
  "handlers/search/ai.ts": "search",
  "handlers/templates/prefill.ts": "templates",
  "handlers/time-entries/polish-narrative.ts": "time entries",
  "lib/agent-skills/law-proposal-draft.ts": "scheduled skill proposals",
  "lib/ai-change-summary.ts": "document change summaries",
  "lib/ai-execution/customer-completion.ts":
    "structured customer answers, for the actions its callers name",
  "lib/case-law/research-answer-runner.ts": "case-law research",
  "lib/document-review/parties.ts": "document review",
  "lib/document-translation/ai.ts": "document translation",
  "lib/document-understanding/description-run.ts": "document descriptions",
  "lib/docx/ai-field-generator.ts": "document fields",
  "lib/properties/column-prompt-suggestion.ts": "matter properties",
  "lib/scheduler/tasks/memory-extractor.ts":
    "AI memory (a scheduled job over compaction summaries)",
  "lib/scouts/document-deadlines.ts": "deadline scouting",
  "lib/uploads/document-naming/document-naming.ts": "document naming",
  "lib/workflow/ai-generate-batch.ts": "workflows",
  "lib/workflow/decisions/decide.ts": "typed decisions",
  "lib/workflow/verdict-engine.ts": "workflows",
};

/** Files the chat turn test covers, and the model helpers themselves. */
const CHAT_TURN_FILES: ReadonlySet<string> = new Set([
  "handlers/chat/multi-model-consult.ts",
  "handlers/chat/stream-chat.ts",
  "handlers/chat/tools/spawn-subagents-tool.ts",
  "lib/tanstack-ai-generate.ts",
]);

const MODEL_HELPER_CALL =
  /\b(?:generateTanStackTextForTask|generateTanStackObjectForTask|streamTanStackTextForTask|streamTanStackObjectForTask|streamChatChunks|generateChatObject|streamChatObject|generateTanStackChatObject|streamTanStackChatRun|runSubagent)\(/u;

const SOURCE_ROOT = path.resolve(import.meta.dir, "../..");

const sourceFilesUnder = (directory: string): string[] =>
  readdirSync(path.join(SOURCE_ROOT, directory), {
    recursive: true,
    withFileTypes: true,
  }).flatMap((entry) => {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) {
      return [];
    }
    const file = repoRelativePath(
      SOURCE_ROOT,
      path.join(entry.parentPath, entry.name),
    );
    return file.includes(".test.") || file.startsWith("tests/") ? [] : [file];
  });

// --- The combinations ---------------------------------------------------------

type TaskCombination = {
  caching: CachingSetting;
  endpoint: ModelEndpoint;
  request: TaskRequestName;
  sendMode: SendMode;
};

const taskCombinationKey = (combination: TaskCombination): string =>
  `${combination.request} on ${endpointKey(combination.endpoint)}; caching ${combination.caching}, ${combination.sendMode}`;

const endpoints = enumerateEndpoints(cassettes);

/** The production predicate that says the product cannot produce
 *  `combination`, if one does. */
const taskRefusal = (combination: TaskCombination): string | undefined => {
  if (
    combination.request === "improve-prompt" &&
    combination.sendMode === CHAT_SEND_MODE.anonymized
  ) {
    return "sendMode: improvePrompt refuses an anonymized prompt";
  }
  return undefined;
};

const taskCombinations = (() => {
  const included: TaskCombination[] = [];
  const excluded: { combination: TaskCombination; predicate: string }[] = [];
  for (const request of ROLE_REQUEST_NAMES) {
    const { settings } = TASK_REQUESTS[request];
    for (const endpoint of endpoints) {
      for (const caching of settings.caching
        ? CACHING_SETTINGS
        : (["off"] as const)) {
        for (const sendMode of settings.sendMode
          ? SEND_MODES
          : (["rawOverride"] as const)) {
          const combination = { caching, endpoint, request, sendMode };
          const refused = taskRefusal(combination);
          if (refused === undefined) {
            included.push(combination);
          } else {
            excluded.push({ combination, predicate: refused });
          }
        }
      }
    }
  }
  return { excluded, included };
})();

/** The requests a combination's run sends, each answered with its
 *  provider's recorded text answer. */
const requestsOf = async (
  combination: TaskCombination,
): Promise<readonly ReplayedRequest[]> => {
  const model = modelOf(cassettes, combination.endpoint);
  const { provider } = combination.endpoint;
  // Every role of the organization answers from the endpoint's model.
  const orgAIConfig = wireOrgAIConfig({
    apiKey: "cassette-replay-no-credentials",
    chatModel: model,
    provider,
    sideModel: model,
  });
  const answer = cassetteFor(cassettes, provider, "text").exchanges[0];
  replay.takeFindings();
  replay.forgetSignedCalls();
  // No queued model: every request is answered as a side call.
  replay.serve({ exchanges: [], model: "no-queued-model" });
  replay.answerSideCalls(answer);
  try {
    const outcome = await Result.tryPromise(
      async () =>
        await TASK_REQUESTS[combination.request].run({
          caching: combination.caching === "on",
          orgAIConfig,
          sendMode: combination.sendMode,
        }),
    );
    const requests = [...replay.requests()];
    // The answer is a text stream whatever the request asked for, so a
    // builder that reads it as something else fails after its request was
    // captured. One that fails before sending anything is the defect itself.
    if (Result.isError(outcome) && requests.length === 0) {
      return panic(
        `${combination.request} built no request: ${String(outcome.error.cause)}`,
      );
    }
    return requests;
  } finally {
    replay.answerSideCalls(undefined);
    replay.takeFindings();
  }
};

const TASK_REQUEST_TIMEOUT_MS = 60_000;

// --- Tests --------------------------------------------------------------------

describe(`role requests: ${String(taskCombinations.included.length)} combinations the product can produce (${String(taskCombinations.excluded.length)} excluded by a production predicate); every one runs`, () => {
  test("every file that calls a model helper is a listed builder or outside the chat surface", () => {
    const listed = new Set<string>([
      ...Object.values(TASK_REQUESTS).map(({ file }) => file),
      ...Object.keys(OUTSIDE_THE_CHAT_SURFACE),
      ...CHAT_TURN_FILES,
    ]);
    const callers = [
      ...sourceFilesUnder("handlers"),
      ...sourceFilesUnder("lib"),
    ]
      .filter((file) =>
        MODEL_HELPER_CALL.test(
          readFileSync(path.join(SOURCE_ROOT, file), "utf-8"),
        ),
      )
      .toSorted();
    expect(callers.filter((file) => !listed.has(file))).toEqual([]);
    // Every listed file still calls one.
    expect(
      [...Object.keys(OUTSIDE_THE_CHAT_SURFACE), ...CHAT_TURN_FILES].filter(
        (file) => !callers.includes(file),
      ),
    ).toEqual([]);
  });

  test("the builders use exactly the model tasks the coverage record calls covered", () => {
    expect(
      [
        ...new Set<string>([
          ...Object.values(TASK_REQUESTS).map(({ task }) => task),
          ...CHAT_ATTEMPT_ROLES,
        ]),
      ].toSorted(),
    ).toEqual(
      Object.entries(MODEL_TASK_COVERAGE)
        .flatMap(([role, coverage]) => ("covered" in coverage ? [role] : []))
        .toSorted(),
    );
  });

  test("every combination names its builder, and every builder runs", () => {
    expect(
      [
        ...new Set(taskCombinations.included.map(({ request }) => request)),
      ].toSorted(),
    ).toEqual(ROLE_REQUEST_NAMES.toSorted());
  });

  for (const combination of taskCombinations.included) {
    test(
      `${taskCombinationKey(combination)}: every request holds to the provider's rules`,
      async () => {
        const sent = await requestsOf(combination);
        const model = modelOf(cassettes, combination.endpoint);
        // The builder reached the provider, on the endpoint's model.
        expect(sent.length).toBeGreaterThan(0);
        expect([...new Set(sent.map((request) => request.model))]).toEqual([
          model,
        ]);
        expect([
          ...new Set(
            sent.flatMap((request) => findProviderRuleViolations(request)),
          ),
        ]).toEqual([]);
      },
      TASK_REQUEST_TIMEOUT_MS,
    );
  }
});
