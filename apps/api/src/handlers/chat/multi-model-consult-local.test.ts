import { EventType } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  CHAT_CONSULT_ERROR_CODE,
  CHAT_CONSULT_MAX_ANSWER_CHARS,
  CHAT_CONSULT_STATUS,
  CHAT_CONSULT_WORKER_STATUS,
  parseChatConsultActivityContent,
} from "@stll/api-contract/chat-consult";
import { DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH } from "@stll/api-contract/desktop-runner";
import { assertProperty } from "@stll/property-testing";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  buildConsultEvidenceSnapshot,
  type ChatConsultPlan,
  resolveChatConsultPlan,
  runConsultWorkers,
  withConsultTerminalSnapshot,
} from "@/api/handlers/chat/multi-model-consult";
import {
  executeLocalConsultCompletion,
  executeLocalConsultToolSubagent,
  type LocalConsultAuditRecord,
  type LocalConsultDeps,
  streamLocalConsultSynthesis,
} from "@/api/handlers/chat/multi-model-consult-local";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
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
    workspaceIds?: readonly string[] | undefined;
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
          workspaceIds: input.workspaceIds,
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
      cloud: undefined,
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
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
      cloud: undefined,
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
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
      cloud: undefined,
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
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

  test("ends a long local answer before a character that would not fit whole", async () => {
    const fitting = "a".repeat(CHAT_CONSULT_MAX_ANSWER_CHARS - 1);
    // Two UTF-16 units, the second one past the limit.
    const answer = `${fitting}\u{20BB7} and more`;
    const localDeps = makeLocalDeps({
      harnesses: ["claude-code", "codex"],
      answersByHarness: { "claude-code": answer, codex: answer },
    });
    const plan = await resolveChatConsultPlan({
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
      cloud: undefined,
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      safeDb: passthroughSafeDb,
      localAgentsEnabled: true,
      readDesktopAIActionPolicy: async () => Result.ok("on"),
    });
    if (Result.isError(plan)) {
      panic(plan.error.message);
    }

    const gen = runConsultWorkers({
      plan: plan.value,
      runId: "local-long-answer",
      history: SAMPLE_HISTORY,
      abortSignal: new AbortController().signal,
      executeWorker: async () => panic("Unexpected cloud call"),
      localDeps,
    });
    let step = await gen.next();
    while (!step.done) {
      step = await gen.next();
    }

    expect(
      step.value.snapshot.workers.map((worker) =>
        worker.status === CHAT_CONSULT_WORKER_STATUS.done
          ? worker.answer === fitting
          : worker.status,
      ),
    ).toEqual([true, true]);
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
      cloud: undefined,
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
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
      cloud: undefined,
      modelTier: MANAGED_MODEL_TIER.standard,
      organizationId: ORG_ID,
      safeDb: passthroughSafeDb,
      localAgentsEnabled: true,
      readDesktopAIActionPolicy: async () => Result.ok("on"),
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
          path: "exhibit.png",
          fileId: "00000000-0000-4000-8000-000000000099",
          fileName: "exhibit.png",
          s3Key: "uploads/exhibit.png",
          source: "message",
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

  test("runs detached read-only plan-mode local subagent with linkedFolderId and refuses non-plan harnesses", async () => {
    const FOLDER_ID = "00000000-0000-4000-8000-000000000055";
    const startedRuns: {
      approvals: string;
      chat: unknown;
      linkedFolderId: string | null;
    }[] = [];
    const baseDeps = makeLocalDeps({
      harnesses: ["claude-code"],
      answersByHarness: { "claude-code": "Checked folder leases." },
    });
    let seq = 0;
    const localDeps: LocalConsultDeps = {
      ...baseDeps,
      toolRun: {
        mcp: { serverName: "stella", url: "https://api.example.test/mcp" },
        workspaceIds: [
          toSafeId<"workspace">("00000000-0000-4000-8000-000000000077"),
        ],
        readNetworkPolicy: async () => Result.ok({ mode: "closed" }),
      },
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
                approvedFolderIds: [FOLDER_ID],
                linkedFolders: [
                  { id: FOLDER_ID, name: "Matter Docs", state: "available" },
                ],
                harnesses: [
                  {
                    id: "claude-code",
                    state: "ready",
                    version: "2.1.0",
                    capabilities: ["completion", "approvals"],
                    approvalModes: ["plan", "ask"],
                    models: [{ id: "claude-sonnet-4-6" }],
                  },
                  {
                    id: "codex",
                    state: "ready",
                    version: "1.0.0",
                    capabilities: ["completion"],
                    approvalModes: ["ask"],
                    models: [{ id: "gpt-5.4" }],
                  },
                ],
              },
            ]),
          ),
        startRun: async (input) => {
          startedRuns.push({
            approvals: input.approvals,
            chat: input.chat,
            linkedFolderId: input.linkedFolderId,
          });
          seq += 1;
          return Result.ok({ type: "assigned", runId: `sub-run-${seq}` });
        },
        readRun: async ({ runId }) =>
          Result.ok(
            asTestRaw<
              Awaited<
                ReturnType<LocalConsultDeps["control"]["readRun"]>
              > extends Result<infer T, unknown>
                ? T
                : never
            >({ runId, state: "finished", outcome: "completed" }),
          ),
        readEvents: async () =>
          Result.ok({
            items: [
              {
                seq: 1,
                message: {
                  chunk: {
                    type: "TEXT_MESSAGE_CONTENT",
                    messageId: "m-sub-1",
                    delta: "Checked folder leases.",
                  },
                },
              },
            ],
            nextAfterSeq: null,
          }),
      },
    };

    const okResult = await executeLocalConsultToolSubagent({
      deps: localDeps,
      target: {
        kind: "local",
        harness: "claude-code",
        modelId: "claude-sonnet-4-6",
      },
      instructions: "Inspect folder.",
      evidence: buildConsultEvidenceSnapshot(SAMPLE_HISTORY),
      linkedFolderId: FOLDER_ID,
      abortSignal: new AbortController().signal,
      timeoutMs: 5000,
    });
    expect(okResult.outcome).toBe("completed");
    expect(startedRuns).toEqual([
      { approvals: "plan", chat: null, linkedFolderId: FOLDER_ID },
    ]);

    // Harness without `plan` mode is refused (monotonic read-only ceiling).
    const refusedResult = await executeLocalConsultToolSubagent({
      deps: localDeps,
      target: { kind: "local", harness: "codex", modelId: "gpt-5.4" },
      instructions: "Inspect folder.",
      evidence: buildConsultEvidenceSnapshot(SAMPLE_HISTORY),
      linkedFolderId: FOLDER_ID,
      abortSignal: new AbortController().signal,
      timeoutMs: 5000,
    });
    expect(refusedResult.outcome).toBe("failed");
    if (refusedResult.outcome === "failed") {
      expect(refusedResult.errorCode).toBe(
        CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
      );
    }
  });

  test("refuses localMode tools when synthesizer is cloud so local folder outputs never leave local synthesis", async () => {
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
        synthesizer: {
          kind: "cloud",
          provider: "openai",
          modelId: "gpt-5.4",
        },
        localMode: "tools",
        linkedFolderId: "00000000-0000-4000-8000-000000000077",
      },
      isLocalRunRequested: false,
      thirdPartyBoundary: { type: "raw" },
      admission: testModelAdmission(ORG_ID, "chat.send"),
      cloud: {
        orgAIConfig: {
          providers: [{ provider: "openai", apiKey: "test-key" }],
          overrideModels: { chat: { provider: "openai", modelId: "gpt-5.4" } },
          decision: null,
        },
        managedAIResidency: "eu",
        primaryModel: stubPrimaryModel,
      },
      modelTier: "standard",
      organizationId: ORG_ID,
      safeDb: passthroughSafeDb,
      localAgentsEnabled: true,
      readDesktopAIActionPolicy: async () => Result.ok("on"),
    });

    expect(Result.isError(planResult)).toBe(true);
    if (Result.isError(planResult)) {
      expect(planResult.error.code).toBe("consult_provider_unsupported");
    }
  });

  test("fails over unpinned local completion on limit_reached to another ready desktop while keeping explicit pins strict", async () => {
    const DESKTOP_2 = "00000000-0000-4000-8000-000000000012";
    const audits: LocalConsultAuditRecord[] = [];
    const startedDesktops: string[] = [];
    let runCounter = 0;

    const localDeps: LocalConsultDeps = {
      owner: { organizationId: ORG_ID, userId: USER_ID },
      runBell: createLocalRunBell(),
      recordAudit: (record) => {
        audits.push(record);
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
                harnesses: [
                  {
                    id: "claude-code",
                    state: "ready",
                    version: "2.1.0",
                    capabilities: ["completion"],
                    models: [{ id: "claude-sonnet-4-6" }],
                  },
                ],
              },
              {
                desktopId: DESKTOP_2,
                connected: true,
                harnesses: [
                  {
                    id: "claude-code",
                    state: "ready",
                    version: "2.1.0",
                    capabilities: ["completion"],
                    models: [{ id: "claude-sonnet-4-6" }],
                  },
                ],
              },
            ]),
          ),
        startCompletionRun: async (input) => {
          startedDesktops.push(input.desktopId);
          runCounter += 1;
          return Result.ok({
            type: "assigned",
            runId: `${input.desktopId}-run-${runCounter}`,
          });
        },
        readRun: async ({ runId }) =>
          Result.ok(
            asTestRaw<
              Awaited<
                ReturnType<LocalConsultDeps["control"]["readRun"]>
              > extends Result<infer T, unknown>
                ? T
                : never
            >({
              runId,
              state: "finished",
              outcome: runId.startsWith(DESKTOP_ID)
                ? "limit_reached"
                : "completed",
              lostReason: null,
            }),
          ),
        readEvents: async () =>
          Result.ok({
            items: [
              {
                seq: 1,
                createdAt: new Date(0),
                message: {
                  type: "run.event",
                  chunk: {
                    type: "TEXT_MESSAGE_CONTENT",
                    messageId: "m-2",
                    delta: "Recovered on desktop 2.",
                  },
                },
              },
            ],
            nextAfterSeq: null,
          }),
        cancelRun: async () => Result.ok({ type: "queued" }),
      },
    };

    const unpinned = await executeLocalConsultCompletion({
      deps: localDeps,
      role: "worker",
      target: {
        kind: "local",
        harness: "claude-code",
        modelId: "claude-sonnet-4-6",
      },
      instructions: "Analyze clause.",
      evidence: buildConsultEvidenceSnapshot(SAMPLE_HISTORY),
      abortSignal: new AbortController().signal,
      timeoutMs: 5000,
    });
    expect(unpinned.outcome).toBe("completed");
    if (unpinned.outcome === "completed") {
      expect(unpinned.desktopId).toBe(DESKTOP_2);
      expect(unpinned.text).toBe("Recovered on desktop 2.");
    }
    expect(startedDesktops).toEqual([DESKTOP_ID, DESKTOP_2]);
    expect(
      audits.map((a) => [a.desktopId, a.executionMode, a.outcome]),
    ).toEqual([
      [DESKTOP_ID, "completion", CHAT_CONSULT_ERROR_CODE.harnessLimited],
      [DESKTOP_2, "completion", "completed"],
    ]);

    // Explicit pin must never fail over to another desktop.
    startedDesktops.length = 0;
    const pinned = await executeLocalConsultCompletion({
      deps: localDeps,
      role: "worker",
      target: {
        kind: "local",
        harness: "claude-code",
        modelId: "claude-sonnet-4-6",
        desktopId: DESKTOP_ID,
      },
      instructions: "Analyze clause.",
      evidence: buildConsultEvidenceSnapshot(SAMPLE_HISTORY),
      abortSignal: new AbortController().signal,
      timeoutMs: 5000,
    });
    expect(pinned.outcome).toBe("failed");
    if (pinned.outcome === "failed") {
      expect(pinned.errorCode).toBe(CHAT_CONSULT_ERROR_CODE.harnessLimited);
    }
    expect(startedDesktops).toEqual([DESKTOP_ID]);
  });

  test("failover shares one logical deadline and skips retry when time is exhausted or on account-wide desktopBusy", async () => {
    const DESKTOP_2 = "00000000-0000-4000-8000-000000000012";
    let clock = 1000;
    const startedDesktops: string[] = [];
    const makeDeps = (busy: boolean): LocalConsultDeps => ({
      owner: { userId: USER_ID, organizationId: ORG_ID },
      runBell: createLocalRunBell(),
      pollMs: 1,
      now: () => clock,
      control: {
        readMemberRunners: async () =>
          Result.ok([
            {
              desktopId: DESKTOP_ID,
              appVersion: "1.0.0",
              connected: true,
              lastSeenAt: new Date(0),
              harnesses: [
                {
                  id: "claude-code",
                  state: "ready",
                  version: "1.0.0",
                  capabilities: ["completion"],
                  approvalModes: ["plan"],
                  models: [
                    {
                      id: "claude-sonnet-4-6",
                      label: "Claude Sonnet 4.6",
                      reasoningEfforts: [],
                    },
                  ],
                },
              ],
              linkedFolders: [],
              approvedFolderIds: [],
            },
            {
              desktopId: DESKTOP_2,
              appVersion: "1.0.0",
              connected: true,
              lastSeenAt: new Date(0),
              harnesses: [
                {
                  id: "claude-code",
                  state: "ready",
                  version: "1.0.0",
                  capabilities: ["completion"],
                  approvalModes: ["plan"],
                  models: [
                    {
                      id: "claude-sonnet-4-6",
                      label: "Claude Sonnet 4.6",
                      reasoningEfforts: [],
                    },
                  ],
                },
              ],
              linkedFolders: [],
              approvedFolderIds: [],
            },
          ]),
        startCompletionRun: async (input) => {
          startedDesktops.push(input.desktopId);
          if (busy) {
            return Result.ok({ type: "completion_busy" });
          }
          // First attempt consumes the entire logical deadline.
          clock += 6000;
          return Result.ok({
            type: "assigned",
            runId: `${input.desktopId}-r1`,
          });
        },
        startRun: async () => Result.ok({ type: "no_computer" }),
        readRun: async ({ runId }) =>
          Result.ok(
            asTestRaw<
              Awaited<
                ReturnType<LocalConsultDeps["control"]["readRun"]>
              > extends Result<infer T, unknown>
                ? T
                : never
            >({
              runId,
              state: "finished",
              outcome: "limit_reached",
              lostReason: null,
            }),
          ),
        readEvents: async () => Result.ok({ items: [], nextAfterSeq: null }),
        cancelRun: async () => Result.ok({ type: "queued" }),
      },
    });

    // Account-wide completion_busy must not waste a second attempt on desktop 2.
    const busyResult = await executeLocalConsultCompletion({
      deps: makeDeps(true),
      role: "worker",
      target: {
        kind: "local",
        harness: "claude-code",
        modelId: "claude-sonnet-4-6",
      },
      instructions: "Analyze clause.",
      evidence: buildConsultEvidenceSnapshot(SAMPLE_HISTORY),
      abortSignal: new AbortController().signal,
      timeoutMs: 5000,
    });
    expect(busyResult.outcome).toBe("failed");
    expect(startedDesktops).toEqual([DESKTOP_ID]);

    // Exhausted logical deadline must not grant a fresh timeout on desktop 2.
    startedDesktops.length = 0;
    clock = 1000;
    const expiredResult = await executeLocalConsultCompletion({
      deps: makeDeps(false),
      role: "worker",
      target: {
        kind: "local",
        harness: "claude-code",
        modelId: "claude-sonnet-4-6",
      },
      instructions: "Analyze clause.",
      evidence: buildConsultEvidenceSnapshot(SAMPLE_HISTORY),
      abortSignal: new AbortController().signal,
      timeoutMs: 5000,
    });
    expect(expiredResult.outcome).toBe("failed");
    expect(startedDesktops).toEqual([DESKTOP_ID]);
  });

  test("Codex + Claude Code tools consult with PDF picks Claude Code for implicit local synthesis in either worker order and honors instruction budget", async () => {
    const orders: readonly (readonly ["codex" | "claude-code", string][])[] = [
      [
        ["codex", "gpt-5.4"],
        ["claude-code", "claude-sonnet-4-6"],
      ],
      [
        ["claude-code", "claude-sonnet-4-6"],
        ["codex", "gpt-5.4"],
      ],
    ];
    const pdfHistory: readonly ChatMessage[] = [
      {
        id: "m-pdf-1",
        role: "user",
        parts: [
          { type: "text", content: "Compare indemnity clauses in this PDF." },
          {
            type: "document",
            source: {
              type: "url",
              value: "https://files.stella.test/lease.pdf",
            },
            metadata: { mimeType: "application/pdf" },
          },
        ],
      },
    ];
    for (const order of orders) {
      const seenInstructions: string[] = [];
      const plan: ChatConsultPlan = {
        localMode: "tools",
        workers: order.map(([harness, modelId], index) => ({
          kind: "local" as const,
          id: `worker-${index + 1}`,
          target: { kind: "local" as const, harness, modelId },
        })),
        synthesizer: {
          kind: "local",
          target: {
            kind: "local",
            harness: order[0]![0],
            modelId: order[0]![1],
          },
          implicit: true,
        },
      };
      const localDeps: LocalConsultDeps = {
        owner: { userId: USER_ID, organizationId: ORG_ID },
        toolRun: {
          workspaceIds: [],
          mcp: { serverName: "stella", url: "https://mcp.stella.test" },
          readNetworkPolicy: async () => Result.ok({ mode: "open" }),
        },
        runBell: createLocalRunBell(),
        pollMs: 1,
        control: {
          readMemberRunners: async () =>
            Result.ok([
              {
                desktopId: DESKTOP_ID,
                appVersion: "1.0.0",
                connected: true,
                lastSeenAt: new Date(0),
                harnesses: [
                  {
                    id: "codex",
                    state: "ready",
                    version: "1.0.0",
                    capabilities: ["completion"],
                    approvalModes: ["plan"],
                    models: [
                      { id: "gpt-5.4", label: "GPT-5.4", reasoningEfforts: [] },
                    ],
                  },
                  {
                    id: "claude-code",
                    state: "ready",
                    version: "1.0.0",
                    capabilities: ["completion", "completion_attachments"],
                    approvalModes: ["plan"],
                    models: [
                      {
                        id: "claude-sonnet-4-6",
                        label: "Claude Sonnet 4.6",
                        reasoningEfforts: [],
                      },
                    ],
                  },
                ],
                linkedFolders: [],
                approvedFolderIds: [],
              },
            ]),
          startCompletionRun: async () => Result.ok({ type: "no_computer" }),
          startRun: async (input) => {
            seenInstructions.push(input.instructions);
            return Result.ok({
              type: "assigned",
              runId: `tool-${input.harness}`,
            });
          },
          readRun: async ({ runId }) =>
            Result.ok(
              asTestRaw<
                Awaited<
                  ReturnType<LocalConsultDeps["control"]["readRun"]>
                > extends Result<infer T, unknown>
                  ? T
                  : never
              >({
                runId,
                state: "finished",
                outcome: "completed",
                lostReason: null,
              }),
            ),
          readEvents: async () =>
            Result.ok({
              items: [
                {
                  seq: 1,
                  createdAt: new Date(0),
                  message: {
                    type: "run.event",
                    chunk: {
                      type: "TEXT_MESSAGE_CONTENT",
                      messageId: "m-1",
                      delta: "Detailed legal analysis. ".repeat(1000),
                    },
                  },
                },
              ],
              nextAfterSeq: null,
            }),
          cancelRun: async () => Result.ok({ type: "queued" }),
        },
      };
      const baseSystemChars = 58_000;
      const gen = runConsultWorkers({
        plan,
        runId: `pdf-order-${order[0]![0]}`,
        history: pdfHistory,
        abortSignal: new AbortController().signal,
        workerTimeoutMs: 5000,
        executeWorker: async () =>
          await Promise.reject(new Error("unexpected cloud dispatch")),
        localDeps,
        baseSystemChars,
      });
      let outcome: Awaited<ReturnType<typeof gen.next>>["value"] | undefined;
      for (;;) {
        const step = await gen.next();
        if (step.done) {
          outcome = step.value;
          break;
        }
      }
      expect(outcome.outcome).toBe("ready_to_synthesize");
      if (outcome.outcome === "ready_to_synthesize") {
        expect(outcome.synthesizer.kind).toBe("local");
        if (outcome.synthesizer.kind === "local") {
          expect(outcome.synthesizer.target.harness).toBe("claude-code");
        }
        expect(
          baseSystemChars + 2 + outcome.synthesisInstructions.length,
        ).toBeLessThanOrEqual(DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH);
      }
      // Tool workers receive the read-only tool prompt, not the conversation-only line.
      for (const instr of seenInstructions) {
        expect(instr).toContain("read-only tools and files");
        expect(instr).not.toContain("only the provided conversation context");
      }
    }
  });

  test("property: concurrent local workers always publish exactly one terminal record even on unexpected throws", async () => {
    await assertProperty(
      "property: concurrent local workers always publish exactly one terminal record even on unexpected throws",
      fc.property(
        fc.array(
          fc.constantFrom("ok" as const, "throw" as const, "limit" as const),
          {
            minLength: 2,
            maxLength: 4,
          },
        ),
        async (outcomes) => {
          const workers = outcomes.map((_, index) => ({
            kind: "local" as const,
            id: `worker-${index + 1}`,
            target: {
              kind: "local" as const,
              harness:
                index % 2 === 0 ? ("codex" as const) : ("claude-code" as const),
              modelId: `model-${index + 1}`,
            },
          }));
          const plan = {
            workers,
            synthesizer: {
              kind: "local" as const,
              target: workers[0]!.target,
              implicit: true as const,
            },
          };
          const outcomeByModel = new Map(
            outcomes.map((outcome, index) => [`model-${index + 1}`, outcome]),
          );
          const localDeps: LocalConsultDeps = {
            owner: { organizationId: ORG_ID, userId: USER_ID },
            runBell: createLocalRunBell(),
            control: {
              readMemberRunners: async () =>
                Result.ok(
                  asTestRaw<
                    Awaited<
                      ReturnType<
                        LocalConsultDeps["control"]["readMemberRunners"]
                      >
                    > extends Result<infer T, unknown>
                      ? T
                      : never
                  >([
                    {
                      desktopId: DESKTOP_ID,
                      connected: true,
                      harnesses: [
                        {
                          id: "codex",
                          state: "ready",
                          version: "1.0.0",
                          capabilities: ["completion"],
                          models: workers.map((w) => ({
                            id: w.target.modelId,
                          })),
                        },
                        {
                          id: "claude-code",
                          state: "ready",
                          version: "1.0.0",
                          capabilities: ["completion"],
                          models: workers.map((w) => ({
                            id: w.target.modelId,
                          })),
                        },
                      ],
                    },
                  ]),
                ),
              startCompletionRun: async (input) => {
                const mode = outcomeByModel.get(input.model);
                if (mode === "throw") {
                  throw new Error("simulated runner control crash");
                }
                return Result.ok({
                  type: "assigned",
                  runId: `run-${input.model}`,
                });
              },
              readRun: async ({ runId }) => {
                const model = runId.replace(/^run-/u, "");
                const mode = outcomeByModel.get(model);
                return Result.ok(
                  asTestRaw<
                    Awaited<
                      ReturnType<LocalConsultDeps["control"]["readRun"]>
                    > extends Result<infer T, unknown>
                      ? T
                      : never
                  >({
                    runId,
                    state: "finished",
                    outcome: mode === "limit" ? "limit_reached" : "completed",
                    lostReason: null,
                  }),
                );
              },
              readEvents: async ({ runId }) =>
                Result.ok({
                  items: [
                    {
                      seq: 1,
                      createdAt: new Date(0),
                      message: {
                        type: "run.event",
                        chunk: {
                          type: "TEXT_MESSAGE_CONTENT",
                          messageId: `msg-${runId}`,
                          delta: `Answer for ${runId}`,
                        },
                      },
                    },
                  ],
                  nextAfterSeq: null,
                }),
              cancelRun: async () => Result.ok({ type: "queued" }),
            },
          };

          const gen = runConsultWorkers({
            plan,
            runId: "prop-run",
            history: SAMPLE_HISTORY,
            abortSignal: new AbortController().signal,
            workerTimeoutMs: 5000,
            executeWorker: async () =>
              await Promise.reject(new Error("unexpected cloud dispatch")),
            localDeps,
          });
          let finalWorkers: readonly { status: string }[] = [];
          for (;;) {
            const step = await gen.next();
            if (step.done) {
              finalWorkers = step.value.snapshot.workers;
              break;
            }
          }
          expect(finalWorkers).toHaveLength(outcomes.length);
          for (let i = 0; i < outcomes.length; i += 1) {
            const expectedStatus =
              outcomes[i] === "ok"
                ? CHAT_CONSULT_WORKER_STATUS.done
                : CHAT_CONSULT_WORKER_STATUS.error;
            expect(finalWorkers[i]?.status).toBe(expectedStatus);
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  test("forwards matter workspaceIds into startCompletionRun for matter-scoped local consults", async () => {
    const wsA = toSafeId<"workspace">("00000000-0000-4000-8000-0000000000a1");
    const wsB = toSafeId<"workspace">("00000000-0000-4000-8000-0000000000b2");
    const captured: (readonly string[] | undefined)[] = [];
    const baseDeps = makeLocalDeps({
      harnesses: ["claude-code"],
      answersByHarness: { "claude-code": "Scoped answer" },
      onStart: (input) => {
        captured.push(input.workspaceIds);
      },
    });
    const evidence = buildConsultEvidenceSnapshot(SAMPLE_HISTORY);

    const scoped = await executeLocalConsultCompletion({
      deps: { ...baseDeps, workspaceIds: [wsA, wsB] },
      target: {
        kind: "local",
        harness: "claude-code",
        modelId: "claude-sonnet-4-6",
      },
      role: "worker",
      instructions: "Review the attached matter excerpts.",
      evidence,
      timeoutMs: 5000,
      abortSignal: new AbortController().signal,
    });
    expect(scoped.outcome).toBe("completed");

    const unscoped = await executeLocalConsultCompletion({
      deps: baseDeps,
      target: {
        kind: "local",
        harness: "claude-code",
        modelId: "claude-sonnet-4-6",
      },
      role: "worker",
      instructions: "General personal question.",
      evidence,
      timeoutMs: 5000,
      abortSignal: new AbortController().signal,
    });
    expect(unscoped.outcome).toBe("completed");

    expect(captured).toEqual([[wsA, wsB], undefined]);
  });
});
