import { EventType } from "@tanstack/ai";
import type { AnyTextAdapter, StreamChunk } from "@tanstack/ai";
import { panic } from "better-result";
import { describe, expect, mock, spyOn, test } from "bun:test";

import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/refusal-constants";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { toSafeId } from "@/api/lib/branded-types";
import { ModelOutputIncompleteError } from "@/api/lib/errors/provider-call-error";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import * as textGeneration from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { cloudOnlyCompletionDeps } from "@/api/tests/helpers/cloud-completion-deps";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { testModelAnalytics } from "@/api/tests/helpers/model-analytics";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

import getSuggestedPrompts, {
  cleanSuggestionsText,
  createGetSuggestedPrompts,
  generateSuggestedPrompts,
  latestAssistantTurnAwaitsUser,
  MAX_SUGGESTION_LENGTH,
  parseSuggestionLine,
} from "./get-suggested-prompts";

const testState = createTestState({ file: import.meta.path, config: env });

describe("suggested prompts usage metering", () => {
  test("does not run static usage preflight before no-op fallbacks", () => {
    expect("requiresUsage" in getSuggestedPrompts.config).toBe(false);
  });
});

describe("suggested prompts turn ownership", () => {
  test("activity updates preserve the latest conversational turn's ownership", () => {
    for (const state of ["input-complete", "complete"] as const) {
      expect(
        latestAssistantTurnAwaitsUser([
          {
            parts: [
              {
                arguments: "{}",
                id: "ask-with-activity",
                name: "ask-user",
                state,
                type: "tool-call",
              },
            ],
            role: "assistant",
          },
          {
            parts: [
              {
                activityType: "Progress",
                content: { status: "waiting" },
                type: "activity",
              },
            ],
            role: "activity",
          },
        ]),
      ).toBe(state === "input-complete");
    }
  });

  test("blocks follow-ups while the latest ask-user call awaits an answer", () => {
    expect(
      latestAssistantTurnAwaitsUser([
        {
          parts: [
            {
              arguments: '{"question":"Which jurisdiction?"}',
              id: "ask-1",
              name: "ask-user",
              state: "input-complete",
              type: "tool-call",
            },
          ],
          role: "assistant",
        },
      ]),
    ).toBe(true);
  });

  test("allows follow-ups after the clarification has been answered", () => {
    expect(
      latestAssistantTurnAwaitsUser([
        {
          parts: [
            {
              arguments: '{"question":"Which jurisdiction?"}',
              id: "ask-1",
              name: "ask-user",
              state: "complete",
              type: "tool-call",
            },
          ],
          role: "assistant",
        },
      ]),
    ).toBe(false);
  });

  test("blocks follow-ups while any tool awaits approval", () => {
    expect(
      latestAssistantTurnAwaitsUser([
        {
          parts: [
            {
              arguments: "{}",
              id: "approval-1",
              name: "save_matter",
              state: "approval-requested",
              type: "tool-call",
            },
          ],
          role: "assistant",
        },
      ]),
    ).toBe(true);
  });
});

describe("cleanSuggestionsText", () => {
  test("extracts clean prompts from plain lines", () => {
    const text =
      "What are the key risks?\nCan you draft a response?\nExplain the governing law section.";

    expect(cleanSuggestionsText(text)).toEqual([
      "What are the key risks?",
      "Can you draft a response?",
      "Explain the governing law section.",
    ]);
  });

  test("strips list markers and numbers", () => {
    const text =
      "1. What are the key risks?\n2. Can you draft a response?\n- Explain the governing law.";

    expect(cleanSuggestionsText(text)).toEqual([
      "What are the key risks?",
      "Can you draft a response?",
      "Explain the governing law.",
    ]);
  });

  test("strips surrounding quotes and bullet points", () => {
    const text = `"What are the key risks?"\n- Can you draft a response?\n(Explain the governing law.)`;

    expect(cleanSuggestionsText(text)).toEqual([
      "What are the key risks?",
      "Can you draft a response?",
      "Explain the governing law.",
    ]);
  });

  test("trims whitespace and filters empty lines", () => {
    const text =
      "  What are the key risks?  \n\n   \n  Can you draft a response?  ";

    expect(cleanSuggestionsText(text)).toEqual([
      "What are the key risks?",
      "Can you draft a response?",
    ]);
  });

  test("limits to 4 prompts", () => {
    const text =
      "First prompt?\nSecond prompt?\nThird prompt?\nFourth prompt?\nFifth prompt?";

    expect(cleanSuggestionsText(text)).toEqual([
      "First prompt?",
      "Second prompt?",
      "Third prompt?",
      "Fourth prompt?",
    ]);
  });

  test("returns empty array for empty input", () => {
    expect(cleanSuggestionsText("")).toEqual([]);
  });

  test("handles lines with only whitespace or markers", () => {
    const text = "-   \n1.   \n   ";

    expect(cleanSuggestionsText(text)).toEqual([]);
  });

  test("preserves prompts that start with digits", () => {
    const text = "3D print analysis?\n2nd amendment summary?";

    expect(cleanSuggestionsText(text)).toEqual([
      "3D print analysis?",
      "2nd amendment summary?",
    ]);
  });
});

describe("suggestion lines are kept whole or dropped", () => {
  test("drops a line over the length limit instead of shortening it", () => {
    const longest = `${"a".repeat(MAX_SUGGESTION_LENGTH - 1)}?`;
    const tooLong = `${longest}x`;

    expect(parseSuggestionLine(longest)).toEqual({
      type: "complete",
      prompt: longest,
    });
    expect(parseSuggestionLine(tooLong)).toEqual({
      type: "dropped",
      reason: "over-length",
    });
    expect(cleanSuggestionsText(`${tooLong}\nWhat changed?`)).toEqual([
      "What changed?",
    ]);
  });
});

// The real generation engine runs; only the provider stream is faked, so the
// finish a provider reports is graded exactly as production grades it.
const providerRun = (
  deltas: readonly string[],
  finishReason: "length" | "stop",
): ResolvedTanStackTextModel => {
  const adapter: AnyTextAdapter = {
    kind: "text",
    name: "suggestions-fixture",
    model: "suggestions-fixture",
    "~types": {
      providerOptions: {},
      inputModalities: ["text"],
      messageMetadataByModality: {},
      toolCapabilities: [],
      toolCallMetadata: {},
      systemPromptMetadata: undefined,
    },
    async *chatStream() {
      yield {
        type: EventType.RUN_STARTED,
        runId: "run-1",
        threadId: "thread-1",
      } satisfies StreamChunk;
      yield {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "message-1",
        role: "assistant",
      } satisfies StreamChunk;
      for (const delta of deltas) {
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "message-1",
          delta,
        } satisfies StreamChunk;
      }
      yield {
        type: EventType.TEXT_MESSAGE_END,
        messageId: "message-1",
      } satisfies StreamChunk;
      yield {
        type: EventType.RUN_FINISHED,
        finishReason,
        runId: "run-1",
        threadId: "thread-1",
      } satisfies StreamChunk;
    },
    structuredOutput: () =>
      panic("Suggested prompts never request structured output"),
  };
  return {
    adapter,
    keySource: "instance",
    modelId: "suggestions-fixture",
    modelOptions: {},
    provider: "openai",
  };
};

const SUGGESTIONS_ORGANIZATION = toSafeId<"organization">(
  "org_suggestions_fixture",
);

const generateFrom = async (model: ResolvedTanStackTextModel) =>
  await generateSuggestedPrompts(
    "User: Co se změnilo v zákoně?",
    {
      analytics: testModelAnalytics(),
      admission: testModelAdmission(
        SUGGESTIONS_ORGANIZATION,
        "chat.suggested-prompts",
      ),
      caching: { enabled: false, reason: "org-disabled" },
      dataClass: "customer",
      managedAIResidency: "eu",
      orgAIConfig: null,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
      storedChat: "raw",
      organizationId: SUGGESTIONS_ORGANIZATION,
      resolveTextModel: () => model,
      serviceTier: "standard",
      tenantWorkspaceIds: [],
      userId: null,
    },
    cloudOnlyCompletionDeps(),
  );

describe("suggested prompts from a provider run", () => {
  const lines = [
    "Jak funguje strop podpory podle § 3a?\n",
    "Co se změnilo od 1. 7. 2025, kd",
  ];

  test("a run cut at the output ceiling yields no prompt, not a cut one", async () => {
    const caught = await generateFrom(providerRun(lines, "length"))
      .then((prompts) => prompts)
      .catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(ModelOutputIncompleteError);
  });

  test("a run that stopped on its own yields every line whole", async () => {
    const whole = [...lines.slice(0, 1), "Co se změnilo od 1. 7. 2025?"];

    expect(await generateFrom(providerRun(whole, "stop"))).toEqual({
      prompts: [
        "Jak funguje strop podpory podle § 3a?",
        "Co se změnilo od 1. 7. 2025?",
      ],
      ranOn: { target: "cloud" },
    });
  });
});

test("suggested prompts usage refusal calls no model and persists nothing", async () => {
  const organizationId = toSafeId<"organization">("org_prompts_refused");
  const userId = toSafeId<"user">("user_prompts_refused");
  const threadId = toSafeId<"chatThread">("thread_prompts_refused");
  let entitlementReads = 0;
  let sourceReads = 0;
  let threadReads = 0;
  let messageReads = 0;
  const persist = mock(() =>
    panic("Refused suggestions attempted persistence"),
  );
  const db = createScopedDbMock({
    query: {
      chatThreads: {
        findFirst: async () => {
          threadReads += 1;
          return {
            chatLocalRunTarget: null,
            workspaceId: null,
            usedAnonymization: false,
            turns: [{ status: "completed" }],
          };
        },
      },
      chatMessages: {
        findMany: async () => {
          messageReads += 1;
          return [
            {
              id: "message_prompts_refused",
              role: "user",
              createdAt: new Date("2026-09-01T00:00:00Z"),
              content: toPersistedChatMessageContentV3({
                data: [{ type: "text", content: "Draft a document" }],
              }),
            },
          ];
        },
      },
    },
    select: (fields: Record<string, unknown>) => {
      if ("usedAnonymization" in fields) {
        return createSelectQueryMock([
          { usedAnonymization: false, chatLocalRunTarget: null },
        ]);
      }
      if ("subjectDecisionId" in fields) {
        sourceReads += 1;
        return createSelectQueryMock([]);
      }
      entitlementReads += 1;
      return createSelectQueryMock([]);
    },
    insert: persist,
    update: persist,
    delete: persist,
    execute: persist,
  });
  const generator = spyOn(
    textGeneration,
    "generateTanStackTextForTask",
  ).mockResolvedValue("Draft a response.");
  testState.setConfig("USAGE_ENFORCEMENT_ENABLED", true);
  testState.setConfig("AI_PROVIDER", "openrouter");
  testState.setConfig("OPENROUTER_API_KEY", "fixture-instance-key");
  testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
  try {
    const result = await getSuggestedPrompts.handler(
      asTestRaw({
        getWorkspaceAccess: async () => null,
        memberRole: sessionMemberRole("owner"),
        getOrgAISettings: createTestOrgAISettingsGetter(),
        params: { threadId },
        query: {},
        request: new Request("https://example.test/prompts"),
        route:
          "/v1/chat/threads/:threadId/suggested-prompts" satisfies ApiRoutePath,
        safeDb: db.safeDb,
        session: { activeOrganizationId: organizationId },
        user: { id: userId },
      }),
    );
    expect(result).toMatchObject({
      code: 402,
      response: {
        code: "usage_limit_exceeded",
        reason: "no_entitlement",
        available: 0,
      },
    });
    expect(entitlementReads).toBe(1);
    expect(sourceReads).toBe(1);
    expect(threadReads).toBe(1);
    expect(messageReads).toBe(2);
    expect(generator).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  } finally {
    generator.mockRestore();
  }
});

test("a thread on the member's computer gets its follow-ups there or not at all, never from a usable cloud model", async () => {
  // A target the contract reads, and one it no longer does (a harness since
  // removed): both name a computer, so neither thread reaches a cloud model.
  const getFollowUps = createGetSuggestedPrompts(cloudOnlyCompletionDeps);
  for (const stored of [
    {
      kind: "local",
      harness: "codex",
      model: "gpt-5-codex",
      approvals: "ask",
      reasoningEffort: null,
    },
    { kind: "local", harness: "opencode", model: "gpt-5-codex" },
  ]) {
    const organizationId = toSafeId<"organization">("org_prompts_local");
    const userId = toSafeId<"user">("user_prompts_local");
    const threadId = toSafeId<"chatThread">("thread_prompts_local");
    const persist = mock(() => panic("Local-thread suggestions persisted"));
    const db = createScopedDbMock({
      query: {
        chatThreads: {
          findFirst: async () => ({
            workspaceId: null,
            usedAnonymization: false,
            turns: [{ status: "completed" }],
          }),
        },
        chatMessages: {
          findMany: async () => [
            {
              id: "message_prompts_local",
              role: "user",
              createdAt: new Date("2026-09-01T00:00:00Z"),
              content: toPersistedChatMessageContentV3({
                data: [{ type: "text", content: "Summarise the brief" }],
              }),
            },
          ],
        },
      },
      select: (fields: Record<string, unknown>) =>
        createSelectQueryMock(
          "usedAnonymization" in fields
            ? [{ usedAnonymization: false, chatLocalRunTarget: stored }]
            : [],
        ),
      insert: persist,
      update: persist,
      delete: persist,
      execute: persist,
    });
    const generator = spyOn(
      textGeneration,
      "generateTanStackTextForTask",
    ).mockResolvedValue("Draft a response.");
    testState.setConfig("AI_PROVIDER", "openrouter");
    testState.setConfig("OPENROUTER_API_KEY", "fixture-instance-key");
    testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
    try {
      const result = await getFollowUps.handler(
        asTestRaw({
          getWorkspaceAccess: async () => null,
          memberRole: sessionMemberRole("owner"),
          getOrgAISettings: createTestOrgAISettingsGetter(),
          params: { threadId },
          query: {},
          request: new Request("https://example.test/prompts"),
          route:
            "/v1/chat/threads/:threadId/suggested-prompts" satisfies ApiRoutePath,
          safeDb: db.safeDb,
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
        }),
      );
      expect(result).toEqual({
        prompts: [],
        absence: {
          type: "unavailable",
          code: CHAT_LOCAL_RUN_REFUSAL.organizationOff,
        },
      });
      expect(generator).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
    } finally {
      generator.mockRestore();
    }
  }
});

test("an archived matter refuses suggested prompts even when no model is available", async () => {
  const organizationId = toSafeId<"organization">("org_prompts_archived");
  const threadRead = mock(() => panic("Refused request read the thread"));
  const db = createScopedDbMock({
    query: { chatThreads: { findFirst: threadRead } },
  });
  const result = await getSuggestedPrompts.handler(
    asTestRaw({
      getWorkspaceAccess: async (id: string) => ({ id, status: "archived" }),
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter({
        orgAIConfig: null,
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
        promptCachingEnabled: null,
        managedAIResidency: null,
      }),
      params: { threadId: toSafeId<"chatThread">("thread_prompts_archived") },
      query: { workspaceId: toSafeId<"workspace">("workspace_archived") },
      request: new Request("https://example.test/prompts"),
      route:
        "/v1/chat/threads/:threadId/suggested-prompts" satisfies ApiRoutePath,
      safeDb: db.safeDb,
      session: { activeOrganizationId: organizationId },
      user: { id: toSafeId<"user">("user_prompts_archived") },
    }),
  );
  expect(result).toMatchObject({ code: 404 });
  expect(threadRead).not.toHaveBeenCalled();
});
