import { EventType } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  CHAT_CONSULT_ERROR_CODE,
  CHAT_CONSULT_STATUS,
  CHAT_CONSULT_WORKER_STATUS,
  parseChatConsultActivityContent,
} from "@stll/api-contract/chat-consult";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  buildConsultEvidenceSnapshot,
  resolveChatConsultPlan,
  runConsultWorkers,
  withConsultTerminalSnapshot,
} from "@/api/handlers/chat/multi-model-consult";
import {
  executeLocalConsultCompletion,
  type LocalConsultAuditRecord,
  type LocalConsultDeps,
  streamLocalConsultSynthesis,
} from "@/api/handlers/chat/multi-model-consult-local";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { MAX_OPEN_CONSULT_COMPLETIONS_PER_MEMBER } from "@/api/lib/desktop-runner/store";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const ORG_ID = toSafeId<"organization">("00000000-0000-4000-8000-000000000001");
const USER_ID = toSafeId<"user">("00000000-0000-4000-8000-000000000002");
const DESKTOP_ID = "00000000-0000-4000-8000-000000000010";
const RAW_BOUNDARY: ChatThirdPartyBoundary = { type: "raw" };

const stubPrimaryModel = asTestRaw<ResolvedTanStackTextModel>({
  provider: "anthropic",
  modelId: "claude-sonnet-4-6",
  keySource: "byok",
});

const passthroughSafeDb: SafeDb = async (fn) =>
  Result.ok(await fn(transactionDouble({})));

const SAMPLE_HISTORY: readonly ChatMessage[] = [
  {
    id: "u1",
    role: "user",
    parts: [{ type: "text", content: "Compare indemnity cap wording." }],
  },
];

const makeLocalDeps = ({
  harnesses,
  answersByHarness,
  onStart,
  onCancel,
  audits,
  hangHarness,
  outcomeByHarness,
}: {
  harnesses: ("codex" | "claude-code")[];
  answersByHarness: Record<string, string>;
  onStart?: (input: {
    harness: string;
    maxOpenCompletions?: number | undefined;
  }) => void;
  onCancel?: (runId: string) => void;
  audits?: LocalConsultAuditRecord[];
  hangHarness?: string;
  outcomeByHarness?: Record<string, "completed" | "failed" | "interrupted">;
}): LocalConsultDeps => {
  const runHarness = new Map<string, string>();
  let seq = 0;
  return {
    owner: { organizationId: ORG_ID, userId: USER_ID },
    recordAudit: (record) => {
      audits?.push(record);
    },
    runBell: {
      listen: () => ({
        wait: async ({ signal }) => {
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
        close: () => undefined,
      }),
    },
    control: {
      readMemberRunners: async () =>
        Result.ok(
          asTestRaw<
            Awaited<
              ReturnType<LocalConsultDeps["control"]["readMemberRunners"]>
            > extends Result<infer T, unknown>
              ? T
              : never
          >([
            {
              desktopId: DESKTOP_ID,
              connected: true,
              harnesses: harnesses.map((id) => ({
                id,
                state: "ready",
                version: "1.0.0",
                capabilities: ["completion"],
                models: [{ id: "gpt-5.4" }, { id: "claude-sonnet-4-6" }],
              })),
            },
          ]),
        ),
      startCompletionRun: async (input) => {
        onStart?.({
          harness: input.harness,
          maxOpenCompletions: input.maxOpenCompletions,
        });
        seq += 1;
        const runId = `local-run-${seq}`;
        runHarness.set(runId, input.harness);
        return Result.ok({ type: "assigned", runId });
      },
      readRun: async ({ runId }) => {
        const harness = runHarness.get(runId);
        const state = harness === hangHarness ? "running" : "finished";
        const outcome =
          state === "finished"
            ? ((harness === undefined
                ? undefined
                : outcomeByHarness?.[harness]) ?? "completed")
            : null;
        return Result.ok(
          asTestRaw<
            Awaited<
              ReturnType<LocalConsultDeps["control"]["readRun"]>
            > extends Result<infer T, unknown>
              ? T
              : never
          >({ runId, state, outcome }),
        );
      },
      readEvents: async ({ runId }) => {
        const harness = runHarness.get(runId) ?? "";
        const text = answersByHarness[harness] ?? "";
        return Result.ok({
          items:
            text.length === 0
              ? []
              : [
                  {
                    seq: 1,
                    message: {
                      chunk: {
                        type: EventType.TEXT_MESSAGE_CONTENT,
                        messageId: `msg-${runId}`,
                        delta: text,
                      },
                    },
                  },
                ],
          nextAfterSeq: null,
        });
      },
      cancelRun: async ({ runId }) => {
        onCancel?.(runId);
        return Result.ok({ type: "queued" });
      },
    },
  };
};

describe("local-only multi-model consult", () => {
  test("defaults synthesizer to local when all workers are local (zero cloud models)", async () => {
    const planResult = await resolveChatConsultPlan({
      consult: {
        workers: [
          {
            kind: "local",
            harness: "claude-code",
            modelId: "claude-sonnet-4-6",
          },
          { kind: "local", harness: "codex", modelId: "gpt-5.4" },
        ],
      },
      isLocalRunRequested: false,
      thirdPartyBoundary: RAW_BOUNDARY,
      admission: testModelAdmission(ORG_ID),
      orgAIConfig: null,
      managedAIResidency: "eu",
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      primaryModel: stubPrimaryModel,
      safeDb: passthroughSafeDb,
      localAgentsEnabled: true,
      readDesktopAIActionPolicy: async () => Result.ok("on"),
    });

    expect(Result.isOk(planResult)).toBe(true);
    if (Result.isOk(planResult)) {
      expect(planResult.value.synthesizer.kind).toBe("local");
      expect(planResult.value.workers.every((w) => w.kind === "local")).toBe(
        true,
      );
    }
  });

  test("refuses local consult when org desktop AI policy is off (no cloud fallback)", async () => {
    const planResult = await resolveChatConsultPlan({
      consult: {
        workers: [
          {
            kind: "local",
            harness: "claude-code",
            modelId: "claude-sonnet-4-6",
          },
          { kind: "local", harness: "codex", modelId: "gpt-5.4" },
        ],
      },
      isLocalRunRequested: false,
      thirdPartyBoundary: RAW_BOUNDARY,
      admission: testModelAdmission(ORG_ID),
      orgAIConfig: null,
      managedAIResidency: "eu",
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      primaryModel: stubPrimaryModel,
      safeDb: passthroughSafeDb,
      localAgentsEnabled: true,
      readDesktopAIActionPolicy: async () => Result.ok("off"),
    });

    expect(Result.isError(planResult)).toBe(true);
    if (Result.isError(planResult)) {
      expect(planResult.error.code).toBe("consult_desktop_policy_disabled");
      expect(planResult.error.status).toBe(403);
    }
  });

  test("runs 100% local workers + local synthesis, passes reserved cap, and audits every run", async () => {
    const startedCaps: (number | undefined)[] = [];
    const audits: LocalConsultAuditRecord[] = [];
    const localDeps = makeLocalDeps({
      harnesses: ["claude-code", "codex"],
      answersByHarness: {
        "claude-code": "Claude Code local opinion",
        codex: "Codex local opinion",
      },
      onStart: ({ maxOpenCompletions }) => {
        startedCaps.push(maxOpenCompletions);
      },
      audits,
    });

    const planResult = await resolveChatConsultPlan({
      consult: {
        workers: [
          {
            kind: "local",
            harness: "claude-code",
            modelId: "claude-sonnet-4-6",
          },
          { kind: "local", harness: "codex", modelId: "gpt-5.4" },
        ],
      },
      isLocalRunRequested: false,
      thirdPartyBoundary: RAW_BOUNDARY,
      admission: testModelAdmission(ORG_ID),
      orgAIConfig: null,
      managedAIResidency: "eu",
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      primaryModel: stubPrimaryModel,
      safeDb: passthroughSafeDb,
      localAgentsEnabled: true,
      readDesktopAIActionPolicy: async () => Result.ok("on"),
    });
    expect(Result.isOk(planResult)).toBe(true);
    if (Result.isError(planResult)) {
      return;
    }

    const gen = runConsultWorkers({
      plan: planResult.value,
      runId: "local-only-1",
      history: SAMPLE_HISTORY,
      abortSignal: new AbortController().signal,
      executeWorker: async () => {
        throw new Error("Unexpected cloud call");
      },
      localDeps,
    });

    let step = await gen.next();
    while (!step.done) {
      step = await gen.next();
    }
    expect(step.value.outcome).toBe("ready_to_synthesize");
    if (step.value.outcome !== "ready_to_synthesize") {
      return;
    }
    expect(step.value.synthesizer.kind).toBe("local");
    if (step.value.synthesizer.kind !== "local") {
      return;
    }

    const synthChunks: PublicStreamChunk[] = [];
    for await (const chunk of withConsultTerminalSnapshot({
      stream: streamLocalConsultSynthesis({
        deps: localDeps,
        target: step.value.synthesizer.target,
        instructions: step.value.synthesisInstructions,
        evidence: buildConsultEvidenceSnapshot(SAMPLE_HISTORY),
        runId: "local-only-1",
        threadId: "thread-1",
        abortSignal: new AbortController().signal,
        timeoutMs: 10_000,
      }),
      messageId: step.value.messageId,
      snapshot: step.value.snapshot,
      actualModelId: step.value.synthesizer.target.modelId,
      abortSignal: new AbortController().signal,
    })) {
      synthChunks.push(chunk);
    }

    expect(startedCaps).toEqual([
      MAX_OPEN_CONSULT_COMPLETIONS_PER_MEMBER,
      MAX_OPEN_CONSULT_COMPLETIONS_PER_MEMBER,
      MAX_OPEN_CONSULT_COMPLETIONS_PER_MEMBER,
    ]);
    expect(audits).toHaveLength(3);
    expect(audits.filter((a) => a.role === "worker")).toHaveLength(2);
    expect(audits.filter((a) => a.role === "synthesizer")).toHaveLength(1);
    expect(
      synthChunks.some(
        (c) =>
          c.type === EventType.ACTIVITY_SNAPSHOT &&
          parseChatConsultActivityContent(c.content)?.status ===
            CHAT_CONSULT_STATUS.completed,
      ),
    ).toBe(true);
  });

  test("refuses image attachments explicitly on local consult without silently dropping", async () => {
    const audits: LocalConsultAuditRecord[] = [];
    const localDeps = makeLocalDeps({
      harnesses: ["codex"],
      answersByHarness: { codex: "should not run" },
      audits,
    });
    const evidence = buildConsultEvidenceSnapshot([
      {
        id: "m-img",
        role: "user",
        parts: [
          { type: "text", content: "Inspect this scan" },
          {
            type: "image",
            source: { type: "url", value: "https://example.invalid/scan.png" },
          },
        ],
      },
    ]);

    const result = await executeLocalConsultCompletion({
      deps: localDeps,
      role: "worker",
      target: { kind: "local", harness: "codex", modelId: "gpt-5.4" },
      instructions: "Review",
      evidence,
      abortSignal: new AbortController().signal,
      timeoutMs: 5000,
    });

    expect(result.outcome).toBe("failed");
    if (result.outcome === "failed") {
      expect(result.errorCode).toBe(
        CHAT_CONSULT_ERROR_CODE.unsupportedAttachment,
      );
    }
    expect(audits.at(0)?.outcome).toBe(
      CHAT_CONSULT_ERROR_CODE.unsupportedAttachment,
    );
  });

  test("returns desktop_unavailable when one harness is offline and discloses it in synthesis", async () => {
    const localDeps = makeLocalDeps({
      harnesses: ["claude-code"],
      answersByHarness: { "claude-code": "Claude local answer" },
    });
    const planResult = await resolveChatConsultPlan({
      consult: {
        workers: [
          {
            kind: "local",
            harness: "claude-code",
            modelId: "claude-sonnet-4-6",
          },
          { kind: "local", harness: "codex", modelId: "gpt-5.4" },
        ],
      },
      isLocalRunRequested: false,
      thirdPartyBoundary: RAW_BOUNDARY,
      admission: testModelAdmission(ORG_ID),
      orgAIConfig: null,
      managedAIResidency: "eu",
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      primaryModel: stubPrimaryModel,
      safeDb: passthroughSafeDb,
      localAgentsEnabled: true,
      readDesktopAIActionPolicy: async () => Result.ok("on"),
    });
    expect(Result.isOk(planResult)).toBe(true);
    if (Result.isError(planResult)) {
      return;
    }

    const gen = runConsultWorkers({
      plan: planResult.value,
      runId: "local-partial",
      history: SAMPLE_HISTORY,
      abortSignal: new AbortController().signal,
      executeWorker: async () => {
        throw new Error("Unused");
      },
      localDeps,
    });

    let step = await gen.next();
    while (!step.done) {
      step = await gen.next();
    }
    expect(step.value.outcome).toBe("ready_to_synthesize");
    if (step.value.outcome === "ready_to_synthesize") {
      const codexWorker = step.value.snapshot.workers.find(
        (w) => w.target.kind === "local" && w.target.harness === "codex",
      );
      expect(codexWorker?.status).toBe(CHAT_CONSULT_WORKER_STATUS.error);
      if (codexWorker?.status === CHAT_CONSULT_WORKER_STATUS.error) {
        expect(codexWorker.errorCode).toBe(
          CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
        );
      }
      expect(step.value.synthesisInstructions).toContain("codex:gpt-5.4");
    }
  });

  test("rejects finished local run with failed outcome even when partial text was emitted", async () => {
    const audits: LocalConsultAuditRecord[] = [];
    const localDeps = makeLocalDeps({
      harnesses: ["codex"],
      answersByHarness: { codex: "partial incomplete text" },
      outcomeByHarness: { codex: "failed" },
      audits,
    });

    const result = await executeLocalConsultCompletion({
      deps: localDeps,
      role: "worker",
      target: { kind: "local", harness: "codex", modelId: "gpt-5.4" },
      instructions: "Review",
      evidence: buildConsultEvidenceSnapshot(SAMPLE_HISTORY),
      abortSignal: new AbortController().signal,
      timeoutMs: 5000,
    });

    expect(result.outcome).toBe("failed");
    if (result.outcome === "failed") {
      expect(result.errorCode).toBe(CHAT_CONSULT_ERROR_CODE.providerError);
    }
    expect(audits.at(0)?.outcome).toBe(CHAT_CONSULT_ERROR_CODE.providerError);
  });

  test("cancels in-flight local completion runs on abort", async () => {
    const cancelled: string[] = [];
    const controller = new AbortController();
    const baseDeps = makeLocalDeps({
      harnesses: ["codex"],
      answersByHarness: {},
      hangHarness: "codex",
      onCancel: (runId) => {
        cancelled.push(runId);
      },
    });
    const localDeps: LocalConsultDeps = {
      ...baseDeps,
      runBell: {
        listen: () => ({
          wait: async () => {
            controller.abort();
          },
          close: () => undefined,
        }),
      },
    };

    const result = await executeLocalConsultCompletion({
      deps: localDeps,
      role: "worker",
      target: { kind: "local", harness: "codex", modelId: "gpt-5.4" },
      instructions: "Review",
      evidence: buildConsultEvidenceSnapshot(SAMPLE_HISTORY),
      abortSignal: controller.signal,
      timeoutMs: 5000,
    });

    expect(result.outcome).toBe("failed");
    if (result.outcome === "failed") {
      expect(result.errorCode).toBe(CHAT_CONSULT_ERROR_CODE.cancelled);
    }
    expect(cancelled).toHaveLength(1);
  });

  test("plans 100% local consult with zero cloud providers and undefined primaryModel", async () => {
    const planResult = await resolveChatConsultPlan({
      consult: {
        workers: [
          { kind: "local", harness: "antigravity", modelId: "gemini-3-pro" },
          { kind: "local", harness: "codex", modelId: "gpt-5.4" },
        ],
      },
      isLocalRunRequested: false,
      thirdPartyBoundary: RAW_BOUNDARY,
      admission: testModelAdmission(ORG_ID),
      orgAIConfig: null,
      managedAIResidency: "eu",
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      primaryModel: undefined,
      safeDb: passthroughSafeDb,
      localAgentsEnabled: true,
      readDesktopAIActionPolicy: async () => Result.ok("on"),
      assertUsageAvailable: async () => Result.ok(undefined),
    });

    expect(Result.isOk(planResult)).toBe(true);
    if (Result.isOk(planResult)) {
      expect(planResult.value.synthesizer.kind).toBe("local");
      expect(planResult.value.workers.map((w) => w.kind)).toEqual([
        "local",
        "local",
      ]);
    }
  });

  test("forwards audited attachments to harnesses reporting completion_attachments", async () => {
    const forwardedCounts: number[] = [];
    const baseDeps = makeLocalDeps({
      harnesses: ["claude-code"],
      answersByHarness: { "claude-code": "Read the attached image." },
    });
    const localDeps: LocalConsultDeps = {
      ...baseDeps,
      attachments: [
        {
          fileId: toSafeId<"userFile">("00000000-0000-4000-8000-000000000099"),
          fileName: "exhibit.png",
          storageKey: "uploads/exhibit.png",
          mimeType: "image/png",
          byteSize: 128,
        },
      ],
      control: {
        ...baseDeps.control,
        readMemberRunners: async () =>
          Result.ok(
            asTestRaw<
              Awaited<
                ReturnType<LocalConsultDeps["control"]["readMemberRunners"]>
              > extends Result<infer T, unknown>
                ? T
                : never
            >([
              {
                desktopId: DESKTOP_ID,
                connected: true,
                harnesses: [
                  {
                    id: "claude-code",
                    state: "ready",
                    version: "2.1.0",
                    capabilities: ["completion", "completion_attachments"],
                    models: [{ id: "claude-sonnet-4-6" }],
                  },
                ],
              },
            ]),
          ),
        startCompletionRun: async (input) => {
          forwardedCounts.push(input.attachments?.length ?? 0);
          return await baseDeps.control.startCompletionRun(input);
        },
      },
    };

    const historyWithImage: ChatMessage[] = [
      {
        id: "m-img",
        role: "user",
        parts: [
          { type: "text", content: "Inspect this exhibit." },
          {
            type: "image",
            source: { type: "data", value: "abc", mimeType: "image/png" },
          },
        ],
      },
    ];

    const result = await executeLocalConsultCompletion({
      deps: localDeps,
      role: "worker",
      target: {
        kind: "local",
        harness: "claude-code",
        modelId: "claude-sonnet-4-6",
      },
      instructions: "Review",
      evidence: buildConsultEvidenceSnapshot(historyWithImage),
      abortSignal: new AbortController().signal,
      timeoutMs: 5000,
    });

    expect(result.outcome).toBe("completed");
    expect(forwardedCounts).toEqual([1]);
  });
});
