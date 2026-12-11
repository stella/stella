import { EventType, StreamProcessor } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  CHAT_CONSULT_ACTIVITY_TYPE,
  CHAT_CONSULT_ERROR_CODE,
  CHAT_CONSULT_STATUS,
  CHAT_CONSULT_WORKER_STATUS,
  parseChatConsultActivityContent,
} from "@stll/api-contract/chat-consult";
import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  chatMessageFromPersisted,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  buildConsultEvidenceSnapshot,
  buildConsultSynthesisInstructions,
  type ChatConsultPlan,
  CONSULT_ALL_WORKERS_FAILED_ERROR_CODE,
  resolveChatConsultPlan,
  runConsultWorkers,
  withConsultTerminalSnapshot,
} from "@/api/handlers/chat/multi-model-consult";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const ORG_ID = toSafeId<"organization">("00000000-0000-4000-8000-000000000001");

const DIRECT_BOUNDARY: ChatThirdPartyBoundary = { type: "raw" };
const ANONYMIZED_BOUNDARY: ChatThirdPartyBoundary = asTestRaw<
  Extract<ChatThirdPartyBoundary, { type: "anonymized" }>
>({
  type: "anonymized",
  session: {},
});

const makeStubModel = (
  provider: ResolvedTanStackTextModel["provider"],
  modelId: string,
): ResolvedTanStackTextModel =>
  asTestRaw<ResolvedTanStackTextModel>({
    provider,
    modelId,
    keySource: "byok",
  });

const passthroughSafeDb: SafeDb = async (fn) =>
  Result.ok(await fn(transactionDouble({})));

const makePlan = (): ChatConsultPlan => ({
  workers: [
    {
      kind: "cloud",
      id: "worker-1",
      target: {
        kind: "cloud",
        provider: "anthropic",
        modelId: "claude-sonnet-5",
      },
      encodedModelId: "anthropic::claude-sonnet-5",
      model: makeStubModel("anthropic", "claude-sonnet-5"),
    },
    {
      kind: "cloud",
      id: "worker-2",
      target: { kind: "cloud", provider: "openai", modelId: "gpt-5.4" },
      encodedModelId: "openai::gpt-5.4",
      model: makeStubModel("openai", "gpt-5.4"),
    },
  ],
  synthesizer: {
    kind: "cloud",
    target: {
      kind: "cloud",
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
    },
    encodedModelId: "anthropic::claude-sonnet-4-6",
    model: makeStubModel("anthropic", "claude-sonnet-4-6"),
  },
});

const SAMPLE_HISTORY: readonly ChatMessage[] = [
  {
    id: "msg-user-1",
    role: "user",
    parts: [
      { type: "text", content: "Does clause 4.2 cap consequential damages?" },
    ],
  },
];

describe("resolveChatConsultPlan", () => {
  test("refuses anonymized mode outright", async () => {
    const result = await resolveChatConsultPlan({
      consult: {
        workers: [
          { kind: "cloud", provider: "anthropic", modelId: "claude-sonnet-5" },
          { kind: "cloud", provider: "openai", modelId: "gpt-5.4" },
        ],
      },
      isLocalRunRequested: false,
      thirdPartyBoundary: ANONYMIZED_BOUNDARY,
      admission: testModelAdmission(ORG_ID),
      orgAIConfig: null,
      managedAIResidency: "eu",
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      primaryModel: makeStubModel("anthropic", "claude-sonnet-4-6"),
      safeDb: passthroughSafeDb,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.code).toBe("consult_anonymized_refused");
      expect(result.error.status).toBe(400);
    }
  });

  test("refuses combining consult with a local run target", async () => {
    const result = await resolveChatConsultPlan({
      consult: {
        workers: [
          { kind: "cloud", provider: "anthropic", modelId: "claude-sonnet-5" },
          { kind: "cloud", provider: "openai", modelId: "gpt-5.4" },
        ],
      },
      isLocalRunRequested: true,
      thirdPartyBoundary: DIRECT_BOUNDARY,
      admission: testModelAdmission(ORG_ID),
      orgAIConfig: null,
      managedAIResidency: "eu",
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      primaryModel: makeStubModel("anthropic", "claude-sonnet-4-6"),
      safeDb: passthroughSafeDb,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.code).toBe("consult_local_target_conflict");
    }
  });

  test("refuses duplicate provider+model targets", async () => {
    const result = await resolveChatConsultPlan({
      consult: {
        workers: [
          { kind: "cloud", provider: "openai", modelId: "gpt-5.4" },
          { kind: "cloud", provider: "openai", modelId: "gpt-5.4" },
        ],
      },
      isLocalRunRequested: false,
      thirdPartyBoundary: DIRECT_BOUNDARY,
      admission: testModelAdmission(ORG_ID),
      orgAIConfig: null,
      managedAIResidency: "eu",
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      primaryModel: makeStubModel("openai", "gpt-5.4"),
      safeDb: passthroughSafeDb,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.code).toBe("consult_duplicate_target");
    }
  });

  test("refuses unentitled cross-provider targets for a BYOK org", async () => {
    const orgAIConfig: OrgAIConfig = {
      providers: [
        {
          provider: "anthropic",
          apiKey: "sk-ant-test",
        },
      ],
      overrideModels: null,
      decision: null,
    };

    const result = await resolveChatConsultPlan({
      consult: {
        workers: [
          { kind: "cloud", provider: "anthropic", modelId: "claude-sonnet-5" },
          { kind: "cloud", provider: "openai", modelId: "gpt-5.4" },
        ],
      },
      isLocalRunRequested: false,
      thirdPartyBoundary: DIRECT_BOUNDARY,
      admission: testModelAdmission(ORG_ID),
      orgAIConfig,
      managedAIResidency: "eu",
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      primaryModel: makeStubModel("anthropic", "claude-sonnet-4-6"),
      safeDb: passthroughSafeDb,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.code).toBe("consult_target_not_entitled");
      expect(result.error.status).toBe(403);
    }
  });
});

describe("buildConsultEvidenceSnapshot & synthesis instructions", () => {
  test("preserves supported image attachments alongside bounded text", () => {
    const imagePart = {
      type: "image" as const,
      source: { type: "url" as const, value: "https://example.invalid/a.png" },
    };
    const snapshot = buildConsultEvidenceSnapshot([
      {
        id: "m1",
        role: "user",
        parts: [{ type: "text", content: "Review this clause" }, imagePart],
      },
    ]);

    expect(snapshot.hasImages).toBe(true);
    expect(snapshot.messages).toHaveLength(1);
    expect(snapshot.messages.at(0)?.parts).toEqual([
      { type: "text", content: "Review this clause" },
      imagePart,
    ]);
  });

  test("wraps completed worker answers in untrusted fences and discloses failures", () => {
    const prompt = buildConsultSynthesisInstructions([
      {
        id: "worker-1",
        target: {
          kind: "cloud",
          provider: "anthropic",
          modelId: "claude-sonnet-5",
        },
        actualProvider: "anthropic",
        actualModelId: "claude-sonnet-5",
        status: CHAT_CONSULT_WORKER_STATUS.done,
        answer: "Clause 4.2 excludes indirect losses.",
      },
      {
        id: "worker-2",
        target: { kind: "cloud", provider: "openai", modelId: "gpt-5.4" },
        status: CHAT_CONSULT_WORKER_STATUS.error,
        errorCode: CHAT_CONSULT_ERROR_CODE.timeout,
        message: "The model timed out before completing a response.",
      },
    ]);

    const openIndex = prompt.indexOf(UNTRUSTED_CONTENT_OPEN);
    const answerIndex = prompt.indexOf("Clause 4.2 excludes indirect losses.");
    const closeIndex = prompt.indexOf(UNTRUSTED_CONTENT_CLOSE, openIndex);
    expect(openIndex).toBeGreaterThanOrEqual(0);
    expect(answerIndex).toBeGreaterThan(openIndex);
    expect(closeIndex).toBeGreaterThan(answerIndex);
    expect(prompt).toContain("Unavailable participants:");
    expect(prompt).toContain("openai:gpt-5.4");
    expect(prompt).toContain("timeout");
  });
});

describe("runConsultWorkers", () => {
  test("streams progressive snapshots and synthesizes on partial failure", async () => {
    const chunks: PublicStreamChunk[] = [];
    const gen = runConsultWorkers({
      plan: makePlan(),
      runId: "run-partial",
      history: SAMPLE_HISTORY,
      abortSignal: new AbortController().signal,
      executeWorker: async ({ worker }) => {
        if (worker.id === "worker-1") {
          return {
            outcome: "completed",
            text: "Anthropic answer: cap applies.",
            usage: {
              promptTokens: 100,
              completionTokens: 25,
              totalTokens: 125,
            },
          };
        }
        return {
          outcome: "failed",
          reason: "run-error",
          message: "The subagent run failed (provider_error).",
          usage: undefined,
        };
      },
    });

    let next = await gen.next();
    while (!next.done) {
      chunks.push(next.value);
      next = await gen.next();
    }
    const outcome = next.value;

    expect(outcome.outcome).toBe("ready_to_synthesize");
    if (outcome.outcome === "ready_to_synthesize") {
      expect(outcome.snapshot.status).toBe(CHAT_CONSULT_STATUS.synthesizing);
      expect(outcome.synthesisInstructions).toContain(
        "Anthropic answer: cap applies.",
      );
      expect(outcome.synthesisInstructions).toContain(
        "Unavailable participants:",
      );
    }
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks.every((c) => c.type === EventType.ACTIVITY_SNAPSHOT)).toBe(
      true,
    );
  });

  test("emits typed RUN_ERROR and skips synthesis when all workers fail", async () => {
    const chunks: PublicStreamChunk[] = [];
    const gen = runConsultWorkers({
      plan: makePlan(),
      runId: "run-all-fail",
      history: SAMPLE_HISTORY,
      abortSignal: new AbortController().signal,
      executeWorker: async () => ({
        outcome: "failed",
        reason: "run-error",
        message: "The subagent run failed (provider_error).",
        usage: undefined,
      }),
    });

    let next = await gen.next();
    while (!next.done) {
      chunks.push(next.value);
      next = await gen.next();
    }

    expect(next.value.outcome).toBe("all_failed");
    const runError = chunks.find((c) => c.type === EventType.RUN_ERROR);
    expect(runError).toBeDefined();
    if (runError?.type === EventType.RUN_ERROR) {
      expect(runError.code).toBe(CONSULT_ALL_WORKERS_FAILED_ERROR_CODE);
    }
  });

  test("cancels workers and suppresses synthesis on abort", async () => {
    const controller = new AbortController();
    const chunks: PublicStreamChunk[] = [];
    const gen = runConsultWorkers({
      plan: makePlan(),
      runId: "run-abort",
      history: SAMPLE_HISTORY,
      abortSignal: controller.signal,
      executeWorker: async ({ abortSignal }) =>
        await new Promise((resolve) => {
          const finish = () =>
            resolve({
              outcome: "failed",
              reason: "run-error",
              message: "Aborted",
              usage: undefined,
            });
          if (abortSignal.aborted) {
            finish();
            return;
          }
          abortSignal.addEventListener("abort", finish, { once: true });
          controller.abort();
        }),
    });

    let next = await gen.next();
    while (!next.done) {
      chunks.push(next.value);
      next = await gen.next();
    }

    expect(next.value.outcome).toBe("cancelled");
    expect(next.value.snapshot.status).toBe(CHAT_CONSULT_STATUS.cancelled);
    for (const worker of next.value.snapshot.workers) {
      expect(worker.status).toBe(CHAT_CONSULT_WORKER_STATUS.error);
      if (worker.status === CHAT_CONSULT_WORKER_STATUS.error) {
        expect(worker.errorCode).toBe(CHAT_CONSULT_ERROR_CODE.cancelled);
      }
    }
  });

  test("live StreamProcessor parts equal persisted and reloaded parts across mid-run reload and synthesis failure", async () => {
    const plan = makePlan();
    const processor = new StreamProcessor({ initialMessages: [] });
    processor.processChunk({
      type: EventType.RUN_STARTED,
      runId: "run-parity",
      threadId: "thread-parity",
      timestamp: 1,
    });

    const secondGate = Promise.withResolvers<undefined>();

    const gen = runConsultWorkers({
      plan,
      runId: "run-parity",
      history: SAMPLE_HISTORY,
      abortSignal: new AbortController().signal,
      executeWorker: async ({ worker }) => {
        if (worker.id === "worker-1") {
          return {
            outcome: "completed",
            text: "Worker 1 complete answer",
            usage: { promptTokens: 50, completionTokens: 12, totalTokens: 62 },
          };
        }
        await secondGate.promise;
        return {
          outcome: "failed",
          reason: "empty",
          message: "Empty response",
          usage: undefined,
        };
      },
    });

    const first = await gen.next();
    if (!first.done) {
      processor.processChunk(first.value);
    }
    const second = await gen.next();
    if (!second.done) {
      processor.processChunk(second.value);
    }

    const midRunMessages = processor.getMessages();
    const midRunActivity = midRunMessages
      .flatMap((m) => m.parts)
      .find((p) => p.type === "activity");
    expect(midRunActivity?.type).toBe("activity");
    if (midRunActivity?.type === "activity") {
      expect(midRunActivity.activityType).toBe(CHAT_CONSULT_ACTIVITY_TYPE);
      const midParsed = parseChatConsultActivityContent(midRunActivity.content);
      expect(midParsed?.status).toBe(CHAT_CONSULT_STATUS.running);
      expect(
        midParsed?.workers.filter(
          (w) => w.status === CHAT_CONSULT_WORKER_STATUS.done,
        ),
      ).toHaveLength(1);
      expect(
        midParsed?.workers.filter(
          (w) => w.status === CHAT_CONSULT_WORKER_STATUS.working,
        ),
      ).toHaveLength(1);
    }

    secondGate.resolve(undefined);
    let step = await gen.next();
    while (!step.done) {
      processor.processChunk(step.value);
      step = await gen.next();
    }
    expect(step.value.outcome).toBe("ready_to_synthesize");
    if (step.value.outcome === "ready_to_synthesize") {
      const failingSynthesis =
        async function* (): AsyncGenerator<PublicStreamChunk> {
          yield {
            type: EventType.RUN_ERROR,
            code: "provider_error",
            message: "Synthesizer failed",
            timestamp: 2,
          };
        };
      const synthEvents: PublicStreamChunk["type"][] = [];
      for await (const chunk of withConsultTerminalSnapshot({
        stream: failingSynthesis(),
        messageId: step.value.messageId,
        snapshot: step.value.snapshot,
        actualProvider: "anthropic",
        actualModelId: "claude-sonnet-4-6",
        abortSignal: new AbortController().signal,
      })) {
        synthEvents.push(chunk.type);
        processor.processChunk(chunk);
        if (chunk.type === EventType.RUN_ERROR) {
          break;
        }
      }
      // Terminal failed snapshot MUST precede RUN_ERROR so consumers that stop
      // on RUN_ERROR still capture the failed activity state.
      expect(synthEvents).toEqual([
        EventType.ACTIVITY_SNAPSHOT,
        EventType.RUN_ERROR,
      ]);
    }

    const liveMessages = processor.getMessages();
    const liveParts = liveMessages
      .flatMap((m) => m.parts)
      .filter((p) => p.type === "activity");
    expect(liveParts).toHaveLength(1);

    const persistedContent = toPersistedChatMessageContentV3({
      data: liveParts,
    });
    const reloadedMessage = chatMessageFromPersisted({
      id: toSafeId<"chatMessage">("00000000-0000-4000-8000-000000000009"),
      role: "assistant",
      content: persistedContent,
    });
    expect(reloadedMessage.parts).toEqual(liveParts);

    const finalPart = reloadedMessage.parts.at(0);
    expect(finalPart?.type).toBe("activity");
    if (finalPart?.type === "activity") {
      const content = parseChatConsultActivityContent(finalPart.content);
      expect(content?.status).toBe(CHAT_CONSULT_STATUS.failed);
      const w1 = content?.workers.find((w) => w.id === "worker-1");
      expect(w1?.status).toBe(CHAT_CONSULT_WORKER_STATUS.done);
      if (w1?.status === CHAT_CONSULT_WORKER_STATUS.done) {
        expect(w1.answer).toBe("Worker 1 complete answer");
      }
    }
  });
});
