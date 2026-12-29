import { EventType, StreamProcessor } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  CHAT_CONSULT_ACTIVITY_TYPE,
  CHAT_CONSULT_ERROR_CODE,
  CHAT_CONSULT_MAX_ANSWER_CHARS,
  CHAT_CONSULT_MAX_PREVIEW_BYTES,
  CHAT_CONSULT_MAX_WORKERS,
  CHAT_CONSULT_STATUS,
  CHAT_CONSULT_WORKER_STATUS,
  parseChatConsultActivityContent,
} from "@stll/api-contract/chat-consult";
import { DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH } from "@stll/api-contract/desktop-runner";
import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";
import { assertProperty } from "@stll/property-testing";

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
  CONSULT_LOCAL_TARGET_CONFLICT,
  type ConsultWorkersOutcome,
  resolveChatConsultPlan,
  runConsultWorkers,
  tailPreviewBytes,
  withConsultTerminalSnapshot,
} from "@/api/handlers/chat/multi-model-consult";
import {
  consultSynthesisInstructions,
  localConsultAnswersMaxChars,
  systemPromptMaxChars,
} from "@/api/handlers/chat/run-instructions";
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
import { EMPTY_FENCE } from "@/api/tests/helpers/whole-prompt";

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
      cloud: {
        orgAIConfig: null,
        managedAIResidency: "eu",
        primaryModel: makeStubModel("anthropic", "claude-sonnet-4-6"),
      },
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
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
      cloud: {
        orgAIConfig: null,
        managedAIResidency: "eu",
        primaryModel: makeStubModel("anthropic", "claude-sonnet-4-6"),
      },
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      safeDb: passthroughSafeDb,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject(CONSULT_LOCAL_TARGET_CONFLICT);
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
      cloud: {
        orgAIConfig: null,
        managedAIResidency: "eu",
        primaryModel: makeStubModel("openai", "gpt-5.4"),
      },
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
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
      cloud: {
        orgAIConfig,
        managedAIResidency: "eu",
        primaryModel: makeStubModel("anthropic", "claude-sonnet-4-6"),
      },
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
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

  // One of the two starts puts a two-unit character across the cut.
  test.each(["", "a"])(
    "ends the evidence with the message it cut (start %p)",
    (start) => {
      const evidence = buildConsultEvidenceSnapshot([
        {
          id: "older",
          role: "user",
          parts: [{ type: "text", content: "Older question" }],
        },
        {
          id: "newest",
          role: "user",
          parts: [
            { type: "text", content: `${start}${"\u{20BB7}".repeat(30_000)}` },
          ],
        },
      ]);

      expect(evidence.messages.map(({ id }) => id)).toEqual(["newest"]);
      expect(JSON.stringify(evidence.messages)).not.toMatch(/\\ud[89a-f]/u);
      expect(JSON.stringify(evidence.messages)).toContain("[truncated]");
    },
  );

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

  test("an answer without room says so and opens no fence", () => {
    const instructions = buildConsultSynthesisInstructions(
      [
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
      ],
      0,
    );
    expect(instructions).toContain("Participant worker-1");
    expect(instructions).toContain("the answer did not fit here");
    expect(instructions).not.toMatch(EMPTY_FENCE);
  });

  test("consult answers keep to the room beside the prompt", async () => {
    await assertProperty(
      "consult answers keep to the room beside the prompt",
      fc.property(
        fc.array(fc.nat({ max: CHAT_CONSULT_MAX_ANSWER_CHARS }), {
          minLength: 1,
          maxLength: CHAT_CONSULT_MAX_WORKERS,
        }),
        fc.nat({
          max: systemPromptMaxChars({
            type: "consult_answer",
            writtenOn: "computer",
          }),
        }),
        (lengths, systemChars) => {
          const system = "s".repeat(systemChars);
          const answers = lengths.map((length, index) =>
            `Answer ${index}. `.padEnd(length, "The notice is valid. "),
          );
          const instructions = consultSynthesisInstructions(
            system,
            buildConsultSynthesisInstructions(
              answers.map((answer, index) => ({
                id: `worker-${index}`,
                target: {
                  kind: "cloud",
                  provider: "anthropic",
                  modelId: "claude-sonnet-5",
                },
                actualProvider: "anthropic",
                actualModelId: "claude-sonnet-5",
                status: CHAT_CONSULT_WORKER_STATUS.done,
                answer,
              })),
              localConsultAnswersMaxChars(system.length),
            ),
          );
          expect(instructions.length).toBeLessThanOrEqual(
            DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH,
          );
          for (const [index, answer] of answers.entries()) {
            const [, stated] =
              new RegExp(
                `Participant worker-${index} [^\\]]*, the first (\\d+) characters`,
                "u",
              ).exec(instructions) ?? [];
            const shown = stated === undefined ? answer.length : Number(stated);
            expect(instructions).toContain(answer.slice(0, shown).trim());
            if (stated !== undefined) {
              expect(instructions).not.toContain(answer.slice(0, shown + 40));
            }
          }
        },
      ),
    );
  });
});

describe("runConsultWorkers", () => {
  test("ends a long answer before a character that would not fit whole", async () => {
    const fitting = "a".repeat(CHAT_CONSULT_MAX_ANSWER_CHARS - 1);
    const gen = runConsultWorkers({
      plan: makePlan(),
      runId: "run-long-answer",
      history: SAMPLE_HISTORY,
      abortSignal: new AbortController().signal,
      executeWorker: async () => ({
        outcome: "completed",
        transcript: [],
        // Two UTF-16 units, the second one past the limit.
        text: `${fitting}\u{20BB7} and more`,
        usage: undefined,
      }),
    });

    let next = await gen.next();
    while (!next.done) {
      next = await gen.next();
    }

    expect(
      next.value.snapshot.workers.map((worker) =>
        worker.status === CHAT_CONSULT_WORKER_STATUS.done
          ? worker.answer === fitting
          : worker.status,
      ),
    ).toEqual([true, true]);
  });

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
            transcript: [],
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
          transcript: [],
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
        transcript: [],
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
              transcript: [],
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
            transcript: [],
            text: "Worker 1 complete answer",
            usage: { promptTokens: 50, completionTokens: 12, totalTokens: 62 },
          };
        }
        await secondGate.promise;
        return {
          outcome: "failed",
          transcript: [],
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

  test("tailPreviewBytes keeps valid UTF-8 tail within byte cap across arbitrary Unicode", async () => {
    const encoder = new TextEncoder();
    await assertProperty(
      "tailPreviewBytes keeps valid UTF-8 tail within byte cap across arbitrary Unicode",
      fc.property(
        fc.string({ minLength: 0, maxLength: 4000 }),
        fc.integer({ min: 16, max: CHAT_CONSULT_MAX_PREVIEW_BYTES }),
        (text, maxBytes) => {
          const preview = tailPreviewBytes(text, maxBytes);
          expect(encoder.encode(preview).byteLength).toBeLessThanOrEqual(
            maxBytes,
          );
          expect(text.endsWith(preview)).toBe(true);
          if (!text.includes("\uFFFD")) {
            expect(preview.includes("\uFFFD")).toBe(false);
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  test("streams coalesced worker previews, drops stale attempts, enforces byte budget, and records terminal durationMs", async () => {
    let clock = 10_000;
    const plan = makePlan();
    const w1Gate = Promise.withResolvers<undefined>();
    const w2Gate = Promise.withResolvers<undefined>();
    const snapshots: NonNullable<
      ReturnType<typeof parseChatConsultActivityContent>
    >[] = [];

    const stream = runConsultWorkers({
      plan,
      runId: "live-preview-run",
      history: SAMPLE_HISTORY,
      abortSignal: new AbortController().signal,
      workerTimeoutMs: 10_000,
      now: () => clock,
      progressFlushMs: 350,
      previewByteBudget: 2400,
      executeWorker: async ({ worker, onProgress }) => {
        if (worker.id === "worker-1") {
          onProgress?.({ attempt: 1, preview: "Draft from attempt 1" });
          // Retry transition clears stale preview immediately and bumps attempt.
          onProgress?.({ attempt: 2, preview: "Fresh attempt 2 preview" });
          // Late callback from older attempt must be ignored.
          onProgress?.({ attempt: 1, preview: "STALE ATTEMPT 1" });
          await w1Gate.promise;
          clock += 1500;
          return {
            outcome: "completed",
            transcript: [],
            text: "Final worker 1 answer",
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
        }
        onProgress?.({ attempt: 1, preview: "Worker 2 partial text" });
        await w2Gate.promise;
        clock += 500;
        return {
          outcome: "completed",
          transcript: [],
          text: "Final worker 2 answer",
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      },
    });

    const step1 = await stream.next();
    expect(step1.done).toBe(false);
    if (!step1.done && step1.value.type === EventType.ACTIVITY_SNAPSHOT) {
      const parsed = parseChatConsultActivityContent(step1.value.content);
      expect(parsed).not.toBeNull();
      if (parsed !== null) {
        snapshots.push(parsed);
        expect(
          parsed.workers.every(
            (w) =>
              w.status === CHAT_CONSULT_WORKER_STATUS.working &&
              w.startedAt === 10_000 &&
              w.attempt === 1,
          ),
        ).toBe(true);
      }
    }

    // Drain the retry/preview frame before settling both workers.
    const step2 = await stream.next();
    expect(step2.done).toBe(false);
    if (!step2.done && step2.value.type === EventType.ACTIVITY_SNAPSHOT) {
      const parsed = parseChatConsultActivityContent(step2.value.content);
      expect(parsed).not.toBeNull();
      if (parsed !== null) {
        snapshots.push(parsed);
        const w1 = parsed.workers.find((w) => w.id === "worker-1");
        expect(w1?.status).toBe(CHAT_CONSULT_WORKER_STATUS.working);
        if (w1?.status === CHAT_CONSULT_WORKER_STATUS.working) {
          expect(w1.attempt).toBe(2);
          expect(w1.preview).toBe("Fresh attempt 2 preview");
        }
      }
    }

    w1Gate.resolve(undefined);
    w2Gate.resolve(undefined);

    let finalOutcome: ConsultWorkersOutcome | undefined;
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        finalOutcome = step.value;
        break;
      }
      if (step.value.type === EventType.ACTIVITY_SNAPSHOT) {
        const parsed = parseChatConsultActivityContent(step.value.content);
        expect(parsed).not.toBeNull();
        if (parsed !== null) {
          snapshots.push(parsed);
        }
      }
    }

    expect(finalOutcome).toBeDefined();
    expect(finalOutcome.outcome).toBe("ready_to_synthesize");
    // No snapshot ever leaked STALE ATTEMPT 1.
    for (const snap of snapshots) {
      for (const worker of snap.workers) {
        if (worker.status === CHAT_CONSULT_WORKER_STATUS.working) {
          expect(worker.preview).not.toBe("STALE ATTEMPT 1");
        }
      }
    }
    // Final settled workers have durationMs and drop live preview/startedAt.
    if (finalOutcome.outcome === "ready_to_synthesize") {
      const w1 = finalOutcome.snapshot.workers.find((w) => w.id === "worker-1");
      expect(w1?.status).toBe(CHAT_CONSULT_WORKER_STATUS.done);
      if (w1?.status === CHAT_CONSULT_WORKER_STATUS.done) {
        expect(w1.attempt).toBe(2);
        expect(w1.durationMs).toBeGreaterThanOrEqual(1500);
        expect("preview" in w1).toBe(false);
        expect("startedAt" in w1).toBe(false);
      }
    }
  });

  test("rejected over-budget previews do not leak into subsequent settlement snapshots", async () => {
    const plan = makePlan();
    const w1Gate = Promise.withResolvers<undefined>();
    const w2Gate = Promise.withResolvers<undefined>();
    const snapshots: NonNullable<
      ReturnType<typeof parseChatConsultActivityContent>
    >[] = [];

    const stream = runConsultWorkers({
      plan,
      runId: "budget-exhausted-run",
      history: SAMPLE_HISTORY,
      abortSignal: new AbortController().signal,
      workerTimeoutMs: 10_000,
      progressFlushMs: 0,
      previewByteBudget: 1,
      executeWorker: async ({ worker, onProgress }) => {
        if (worker.id === "worker-1") {
          onProgress?.({ attempt: 1, preview: "OVER_BUDGET_PREVIEW" });
          await w1Gate.promise;
          return {
            outcome: "completed",
            transcript: [],
            text: "Worker 1 done",
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          };
        }
        await w2Gate.promise;
        return {
          outcome: "completed",
          transcript: [],
          text: "Worker 2 done",
          usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        };
      },
    });

    const first = await stream.next();
    expect(first.done).toBe(false);
    // Settle worker-2 while worker-1 is still working; worker-1's over-budget
    // preview must not have mutated workerRecords or leaked into this snapshot.
    w2Gate.resolve(undefined);
    const second = await stream.next();
    expect(second.done).toBe(false);
    if (!second.done && second.value.type === EventType.ACTIVITY_SNAPSHOT) {
      const parsed = parseChatConsultActivityContent(second.value.content);
      expect(parsed).not.toBeNull();
      if (parsed !== null) {
        snapshots.push(parsed);
      }
    }
    w1Gate.resolve(undefined);
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        break;
      }
      if (step.value.type === EventType.ACTIVITY_SNAPSHOT) {
        const parsed = parseChatConsultActivityContent(step.value.content);
        if (parsed !== null) {
          snapshots.push(parsed);
        }
      }
    }
    for (const snap of snapshots) {
      for (const worker of snap.workers) {
        if (worker.status === CHAT_CONSULT_WORKER_STATUS.working) {
          expect(worker.preview).toBeUndefined();
        }
      }
    }
  });
});
