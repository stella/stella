import { EventType } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import "@/api/tests/setup-env";

import {
  CHAT_CONSULT_ERROR_CODE,
  CHAT_CONSULT_LOCAL_MODE,
  CHAT_CONSULT_WORKER_STATUS,
  parseChatConsultActivityContent,
} from "@stll/api-contract/chat-consult";
import {
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_PROTOCOL,
  DESKTOP_RUNNER_TIMING,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerHarnessCapability,
  parseDesktopRunnerFrame,
} from "@stll/api-contract/desktop-runner";
import { CHAT_TURN_BUDGET } from "@stll/chat-limits";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  chatThreads,
  desktopRunnerCommands,
  desktopRunnerRuns,
  desktopRunners,
  userFiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { createChatTurnBudget } from "@/api/handlers/chat/chat-turn-budget";
import {
  type ChatConsultPlan,
  type ConsultWorkersOutcome,
  runConsultWorkers,
} from "@/api/handlers/chat/multi-model-consult";
import {
  executeLocalConsultToolSubagent,
  type LocalConsultDeps,
} from "@/api/handlers/chat/multi-model-consult-local";
import { guardProviderHistory } from "@/api/handlers/chat/provider-history";
import { runConsultChatAttempt } from "@/api/handlers/chat/stream-chat";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { ChatSafePromptLayers } from "@/api/lib/chat/chat-prompt-layers";
import {
  guardModelSystemPrompt,
  guardModelToolSchemas,
} from "@/api/lib/chat/model-ingress-guard";
import { ToolCallIdLedger } from "@/api/lib/chat/unique-tool-call-ids";
import { createDesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import { maskRunMessage } from "@/api/lib/desktop-runner/run-output-mask";
import * as desktopRunnerRuntime from "@/api/lib/desktop-runner/runtime";
import {
  type DesktopRunnerDb,
  endRunsWithoutMatters,
  markRunStartsSending,
  persistRunMessage,
  recordRunAccepted,
} from "@/api/lib/desktop-runner/store";
import { createUserFileKey } from "@/api/lib/file-key";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
  type TestIds,
} from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

const HARNESS_VERSION = "2.1.400";
const clock = createTestClock();
const testState = createTestState({ file: import.meta.path, config: env });

let testDb: TestDatabase;
let ids: TestIds;

// timeout: booting the full PGlite schema can exceed the default hook budget.
testState.beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
}, 60_000);

afterAll(releaseTestDb);

type HarnessSpec = {
  readonly id: "claude-code" | "codex";
  readonly capabilities: readonly DesktopRunnerHarnessCapability[];
  readonly approvalModes: readonly DesktopRunnerApprovalMode[];
  readonly modelId: string;
};

type ComputerBehaviour =
  | {
      readonly type: "stream_answer";
      readonly chunks: readonly string[];
      /** Optional gate awaited after persisting the first chunk before finishing. */
      readonly afterFirstChunkGate?: Promise<undefined> | undefined;
    }
  | {
      readonly type: "limit_reached";
      readonly partialText?: string | undefined;
    };

const connectComputer = async ({
  harnesses,
  lastSeenOffsetMs = 0,
  linkedFolders = [],
  approvedFolderIds = [],
}: {
  harnesses: readonly HarnessSpec[];
  lastSeenOffsetMs?: number | undefined;
  linkedFolders?: readonly {
    id: string;
    name: string;
    state: "available" | "missing";
  }[];
  approvedFolderIds?: readonly string[];
}) => {
  const desktopId = Bun.randomUUIDv7();
  const binding = {
    userId: ids.userA1,
    organizationId: ids.orgA,
    desktopId,
    deviceJkt: `jkt-${desktopId}`,
    keyId: `key-${desktopId}`,
  };
  const seenAt = new Date(clock.now() + lastSeenOffsetMs);
  await testDb.insert(desktopRunners).values({
    ...binding,
    connection: "connected",
    sessionId: Bun.randomUUIDv7(),
    instanceId: "consult-db-test",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: harnesses.map((harness) => ({
      id: harness.id,
      state: "ready" as const,
      version: HARNESS_VERSION,
      capabilities: [...harness.capabilities],
      approvalModes: [...harness.approvalModes],
      models: [
        { id: harness.modelId, label: harness.modelId, isDefault: true },
      ],
    })),
    linkedFolders: [...linkedFolders],
    approvedFolderIds: [...approvedFolderIds],
    connectedAt: seenAt,
    lastSeenAt: seenAt,
  });
  return binding;
};

const disconnectComputer = async (desktopId: string) => {
  await testDb
    .update(desktopRunners)
    .set({
      connection: "disconnected",
      lastSeenAt: new Date(clock.now() - 86_400_000),
    })
    .where(eq(desktopRunners.desktopId, desktopId));
};

const createComputerBell = () => {
  let rung = Promise.withResolvers<undefined>();
  return {
    ring: () => {
      rung.resolve(undefined);
    },
    next: async () => {
      await rung.promise;
      rung = Promise.withResolvers<undefined>();
    },
  };
};

const framed = (message: object) => {
  const frame = parseDesktopRunnerFrame(JSON.stringify(message));
  if (frame.type !== "message") {
    return panic(`Unexpected desktop runner frame type: ${frame.type}`);
  }
  return frame.message;
};

const storedRunStartSchema = v.object({
  type: v.string(),
  harness: v.optional(v.string()),
  linkedFolderId: v.optional(v.nullable(v.string())),
  policy: v.optional(v.object({ approvals: v.optional(v.string()) })),
});
type StoredRunStart = v.InferOutput<typeof storedRunStartSchema>;

const serveComputer = ({
  binding,
  behaviourFor,
  runBell,
  bell,
}: {
  binding: Awaited<ReturnType<typeof connectComputer>>;
  behaviourFor: (frame: StoredRunStart) => ComputerBehaviour;
  runBell: ReturnType<typeof createLocalRunBell>;
  bell: ReturnType<typeof createComputerBell>;
}) => {
  const db = asTestRaw<DesktopRunnerDb>(testDb);
  const received: StoredRunStart[] = [];
  const served = new Set<string>();
  const stopped = Promise.withResolvers<"stopped">();

  const serving = (async () => {
    for (;;) {
      const woke = await Promise.race([
        bell.next().then(() => "rung" as const),
        stopped.promise,
      ]);
      if (woke === "stopped") {
        return;
      }
      // db-await-in-loop: one read of queued commands per doorbell wake.
      const commands = await testDb
        .select({
          runId: desktopRunnerCommands.runId,
          payload: desktopRunnerCommands.payload,
        })
        .from(desktopRunnerCommands)
        .innerJoin(
          desktopRunnerRuns,
          eq(desktopRunnerRuns.runId, desktopRunnerCommands.runId),
        )
        .where(
          and(
            eq(desktopRunnerRuns.desktopId, binding.desktopId),
            eq(desktopRunnerCommands.kind, "run.start"),
          ),
        );
      for (const { runId, payload } of commands) {
        if (served.has(runId)) {
          continue;
        }
        served.add(runId);
        const parsed = v.parse(storedRunStartSchema, payload);
        received.push(parsed);
        const behaviour = behaviourFor(parsed);
        const now = new Date(clock.now());
        await recordRunAccepted(db, {
          binding,
          runId,
          now,
          leaseMs: DESKTOP_RUNNER_TIMING.leaseMs,
        });
        const frames =
          behaviour.type === "stream_answer"
            ? [
                ...behaviour.chunks.map((delta, index) =>
                  framed({
                    type: "run.event",
                    runId,
                    seq: index + 1,
                    chunk: {
                      type: "TEXT_MESSAGE_CONTENT",
                      messageId: `msg-${runId}`,
                      delta,
                      timestamp: index + 1,
                    },
                  }),
                ),
                framed({
                  type: "run.finished",
                  runId,
                  seq: behaviour.chunks.length + 1,
                  outcome: "completed",
                  harnessSessionId: null,
                }),
              ]
            : [
                ...(behaviour.partialText === undefined
                  ? []
                  : [
                      framed({
                        type: "run.event",
                        runId,
                        seq: 1,
                        chunk: {
                          type: "TEXT_MESSAGE_CONTENT",
                          messageId: `msg-${runId}`,
                          delta: behaviour.partialText,
                          timestamp: 1,
                        },
                      }),
                    ]),
                framed({
                  type: "run.finished",
                  runId,
                  seq: behaviour.partialText === undefined ? 1 : 2,
                  outcome: "limit_reached",
                  harnessSessionId: null,
                }),
              ];
        for (const [frameIndex, message] of frames.entries()) {
          if (message.type === "run.event" || message.type === "run.finished") {
            await persistRunMessage(db, {
              binding,
              message: maskRunMessage(message),
              now,
              leaseMs: DESKTOP_RUNNER_TIMING.leaseMs,
              limits: DESKTOP_RUNNER_LIMITS,
            });
            runBell.ring(runId);
            if (
              frameIndex === 0 &&
              behaviour.type === "stream_answer" &&
              behaviour.afterFirstChunkGate !== undefined
            ) {
              await behaviour.afterFirstChunkGate;
            }
          }
        }
      }
    }
  })();

  return {
    received,
    stop: async () => {
      stopped.resolve("stopped");
      await serving;
    },
  };
};

const createHarnessControl = () => {
  const bell = createComputerBell();
  const runBell = createLocalRunBell();
  const control = createDesktopRunnerControl({
    db: asTestRaw<DesktopRunnerDb>(testDb),
    now: () => new Date(clock.now()),
    doorbell: {
      ring: bell.ring,
      listen: async () =>
        await Promise.resolve(async () => await Promise.resolve()),
    },
  });
  return { bell, runBell, control };
};

const SAMPLE_HISTORY: ChatMessage[] = [
  {
    id: "user-1",
    role: "user",
    parts: [{ type: "text", content: "Compare indemnity cap clauses." }],
  },
];

describe("local multi-model consult DB integration", () => {
  test("fails over unpinned local completion across two real connected desktops on limit_reached and streams attempt 2", async () => {
    const { bell, runBell, control } = createHarnessControl();
    const desktopA = await connectComputer({
      lastSeenOffsetMs: 2000,
      harnesses: [
        {
          id: "claude-code",
          capabilities: ["completion"],
          approvalModes: ["ask"],
          modelId: "sonnet",
        },
        {
          id: "codex",
          capabilities: ["completion"],
          approvalModes: ["ask"],
          modelId: "gpt-5.4",
        },
      ],
    });
    const desktopB = await connectComputer({
      lastSeenOffsetMs: 1000,
      harnesses: [
        {
          id: "claude-code",
          capabilities: ["completion"],
          approvalModes: ["ask"],
          modelId: "sonnet",
        },
      ],
    });

    const desktopBGate = Promise.withResolvers<undefined>();
    const serverA = serveComputer({
      binding: desktopA,
      runBell,
      bell,
      behaviourFor: (frame) =>
        frame.type === "run.start" && frame.harness === "claude-code"
          ? { type: "limit_reached", partialText: "Partial from A" }
          : { type: "stream_answer", chunks: ["Codex ", "answer from A"] },
    });
    const serverB = serveComputer({
      binding: desktopB,
      runBell,
      bell,
      behaviourFor: () => ({
        type: "stream_answer",
        chunks: ["Claude ", "answer from B"],
        afterFirstChunkGate: desktopBGate.promise,
      }),
    });

    try {
      const localDeps: LocalConsultDeps = {
        control,
        runBell,
        owner: { userId: ids.userA1, organizationId: ids.orgA },
        pollMs: 20,
      };
      const plan: ChatConsultPlan = {
        workers: [
          {
            id: "worker-1",
            kind: "local",
            target: {
              kind: "local",
              harness: "claude-code",
              modelId: "sonnet",
            },
          },
          {
            id: "worker-2",
            kind: "local",
            target: { kind: "local", harness: "codex", modelId: "gpt-5.4" },
          },
        ],
        synthesizer: {
          kind: "local",
          target: { kind: "local", harness: "claude-code", modelId: "sonnet" },
          implicit: true,
        },
        localMode: CHAT_CONSULT_LOCAL_MODE.completion,
      };

      const stream = runConsultWorkers({
        plan,
        runId: "db-failover-run",
        history: SAMPLE_HISTORY,
        abortSignal: new AbortController().signal,
        workerTimeoutMs: 10_000,
        progressFlushMs: 0,
        executeWorker: () =>
          panic("Cloud executor must not run for local plan"),
        localDeps,
      });

      const snapshots: NonNullable<
        ReturnType<typeof parseChatConsultActivityContent>
      >[] = [];
      let sawAttempt2Preview = false;
      let outcome: ConsultWorkersOutcome | undefined;
      for (;;) {
        const step = await stream.next();
        if (step.done) {
          outcome = step.value;
          break;
        }
        if (step.value.type === EventType.ACTIVITY_SNAPSHOT) {
          const parsed = parseChatConsultActivityContent(step.value.content);
          if (parsed !== null) {
            snapshots.push(parsed);
            const w1Live = parsed.workers.find((w) => w.id === "worker-1");
            if (
              !sawAttempt2Preview &&
              w1Live?.status === CHAT_CONSULT_WORKER_STATUS.working &&
              w1Live.attempt === 2 &&
              w1Live.preview?.includes("Claude ") === true
            ) {
              expect(w1Live.preview).not.toContain("Partial from A");
              sawAttempt2Preview = true;
              desktopBGate.resolve(undefined);
            }
          }
        }
      }

      expect(sawAttempt2Preview).toBe(true);
      expect(outcome.outcome).toBe("ready_to_synthesize");
      // Desktop A saw both initial claude-code (limit_reached) and codex;
      // Desktop B received the failover claude-code run.
      expect(serverA.received.length).toBe(2);
      expect(serverB.received.length).toBe(1);

      const finalSnapshot = snapshots.at(-1);
      expect(finalSnapshot).toBeDefined();
      const w1 = finalSnapshot?.workers.find((w) => w.id === "worker-1");
      const w2 = finalSnapshot?.workers.find((w) => w.id === "worker-2");
      expect(w1?.status).toBe(CHAT_CONSULT_WORKER_STATUS.done);
      expect(w2?.status).toBe(CHAT_CONSULT_WORKER_STATUS.done);
      if (w1?.status === CHAT_CONSULT_WORKER_STATUS.done) {
        expect(w1.answer).toBe("Claude answer from B");
        expect(w1.attempt).toBe(2);
        expect(w1.desktopId).toBe(desktopB.desktopId);
      }
      if (w2?.status === CHAT_CONSULT_WORKER_STATUS.done) {
        expect(w2.answer).toBe("Codex answer from A");
        expect(w2.desktopId).toBe(desktopA.desktopId);
      }
    } finally {
      desktopBGate.resolve(undefined);
      await serverA.stop();
      await serverB.stop();
      await disconnectComputer(desktopA.desktopId);
      await disconnectComputer(desktopB.desktopId);
    }
  });

  test("admits detached plan-mode tool subagent with approved linkedFolderId and refuses unapproved folders", async () => {
    const { bell, runBell, control } = createHarnessControl();
    const approvedFolderId = Bun.randomUUIDv7();
    const unapprovedFolderId = Bun.randomUUIDv7();
    const desktop = await connectComputer({
      lastSeenOffsetMs: 5000,
      linkedFolders: [
        { id: approvedFolderId, name: "Matters", state: "available" },
        { id: unapprovedFolderId, name: "Private", state: "available" },
      ],
      approvedFolderIds: [approvedFolderId],
      harnesses: [
        {
          id: "claude-code",
          capabilities: ["completion", "completion_attachments"],
          approvalModes: ["ask", "plan"],
          modelId: "sonnet",
        },
      ],
    });
    const server = serveComputer({
      binding: desktop,
      runBell,
      bell,
      behaviourFor: () => ({
        type: "stream_answer",
        chunks: ["Inspected ", "folder files."],
      }),
    });

    try {
      const baseDeps: LocalConsultDeps = {
        control,
        runBell,
        owner: { userId: ids.userA1, organizationId: ids.orgA },
        pollMs: 20,
        toolRun: {
          mcp: { serverName: "stella", url: "https://api.example.test/mcp" },
          workspaceIds: [ids.wsA1],
          readNetworkPolicy: async () =>
            await Promise.resolve(Result.ok({ mode: "open" as const })),
        },
      };
      const target = {
        kind: "local" as const,
        harness: "claude-code" as const,
        modelId: "sonnet",
        desktopId: desktop.desktopId,
      };
      const evidence = {
        messages: SAMPLE_HISTORY,
        hasImages: false,
        documentMimeTypes: [],
      };

      const unapproved = await executeLocalConsultToolSubagent({
        deps: baseDeps,
        target,
        instructions: "Summarize folder contents.",
        evidence,
        linkedFolderId: unapprovedFolderId,
        abortSignal: new AbortController().signal,
        timeoutMs: 10_000,
      });
      expect(unapproved.outcome).toBe("failed");

      const result = await executeLocalConsultToolSubagent({
        deps: baseDeps,
        target,
        instructions: "Summarize folder contents.",
        evidence,
        linkedFolderId: approvedFolderId,
        abortSignal: new AbortController().signal,
        timeoutMs: 10_000,
      });

      expect(result).toMatchObject({ outcome: "completed" });
      if (result.outcome === "completed") {
        expect(result.text).toBe("Inspected folder files.");
        expect(result.desktopId).toBe(desktop.desktopId);
      }
      expect(server.received.length).toBe(1);
      const startFrame = server.received.at(0);
      expect(startFrame?.type).toBe("run.start");
      expect(startFrame?.linkedFolderId).toBe(approvedFolderId);
      expect(startFrame?.policy?.approvals).toBe("plan");
    } finally {
      await server.stop();
      await disconnectComputer(desktop.desktopId);
    }
  });

  test("derives implicit local synthesizer for binary attachments from live desktopRunners capability rows", async () => {
    const { bell, runBell, control } = createHarnessControl();
    const desktop = await connectComputer({
      lastSeenOffsetMs: 10_000,
      harnesses: [
        {
          id: "codex",
          capabilities: ["completion"],
          approvalModes: ["ask"],
          modelId: "gpt-5.4",
        },
        {
          id: "claude-code",
          capabilities: ["completion", "completion_attachments"],
          approvalModes: ["ask"],
          modelId: "sonnet",
        },
      ],
    });
    const server = serveComputer({
      binding: desktop,
      runBell,
      bell,
      behaviourFor: (frame) =>
        frame.type === "run.start" && frame.harness === "codex"
          ? { type: "stream_answer", chunks: ["Codex text-only view"] }
          : { type: "stream_answer", chunks: ["Claude PDF view"] },
    });

    try {
      const localDeps: LocalConsultDeps = {
        control,
        runBell,
        owner: { userId: ids.userA1, organizationId: ids.orgA },
        pollMs: 20,
        attachments: [
          {
            path: "lease.pdf",
            fileId: "00000000-0000-4000-8000-000000000099",
            fileName: "lease.pdf",
            s3Key: "uploads/lease.pdf",
            source: "message",
          },
        ],
      };
      // Codex is listed first, yet only Claude Code advertises completion_attachments.
      const plan: ChatConsultPlan = {
        workers: [
          {
            id: "worker-1",
            kind: "local",
            target: { kind: "local", harness: "codex", modelId: "gpt-5.4" },
          },
          {
            id: "worker-2",
            kind: "local",
            target: {
              kind: "local",
              harness: "claude-code",
              modelId: "sonnet",
            },
          },
        ],
        synthesizer: {
          kind: "local",
          target: { kind: "local", harness: "codex", modelId: "gpt-5.4" },
          implicit: true,
        },
        localMode: CHAT_CONSULT_LOCAL_MODE.completion,
      };

      const stream = runConsultWorkers({
        plan,
        runId: "db-pdf-synth-run",
        history: SAMPLE_HISTORY,
        abortSignal: new AbortController().signal,
        workerTimeoutMs: 10_000,
        executeWorker: () =>
          panic("Cloud executor must not run for local plan"),
        localDeps,
      });

      let outcome: ConsultWorkersOutcome | undefined;
      for (;;) {
        const step = await stream.next();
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
      }
    } finally {
      await server.stop();
      await disconnectComputer(desktop.desktopId);
    }
  });

  test("runConsultChatAttempt records only the chat's drawn-on matters: losing history matter B ends the run and signs no attachment link, losing unrelated C does not, and a personal chat keeps []", async () => {
    const matterA = createSafeId<"workspace">();
    const matterB = createSafeId<"workspace">();
    const matterC = createSafeId<"workspace">();
    const matterThreadId = createSafeId<"chatThread">();
    const personalThreadId = createSafeId<"chatThread">();
    const attachmentFileId = createSafeId<"userFile">();

    await testDb.insert(workspaces).values([
      {
        id: matterA,
        organizationId: ids.orgA,
        clientId: ids.contactA,
        name: "Consult Matter A",
        reference: "REF-CA",
        status: "active",
      },
      {
        id: matterB,
        organizationId: ids.orgA,
        clientId: ids.contactA,
        name: "Consult Matter B",
        reference: "REF-CB",
        status: "active",
      },
      {
        id: matterC,
        organizationId: ids.orgA,
        clientId: ids.contactA,
        name: "Consult Matter C",
        reference: "REF-CC",
        status: "active",
      },
    ]);
    await testDb.insert(workspaceMembers).values([
      {
        id: createSafeId<"workspaceMember">(),
        workspaceId: matterA,
        userId: ids.userA1,
      },
      {
        id: createSafeId<"workspaceMember">(),
        workspaceId: matterB,
        userId: ids.userA1,
      },
      {
        id: createSafeId<"workspaceMember">(),
        workspaceId: matterC,
        userId: ids.userA1,
      },
    ]);
    await testDb.insert(chatThreads).values([
      {
        id: matterThreadId,
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceId: matterA,
        dataWorkspaceIds: [matterB],
        title: "Consult in A with history from B",
      },
      {
        id: personalThreadId,
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceId: null,
        dataWorkspaceIds: [],
        title: "Personal consult without a matter",
      },
    ]);
    const attachmentS3Key = createUserFileKey({
      fileId: attachmentFileId,
      mimeType: "application/pdf",
      organizationId: ids.orgA,
    });
    await testDb.insert(userFiles).values({
      id: attachmentFileId,
      userId: ids.userA1,
      threadId: matterThreadId,
      fileName: "exhibit.pdf",
      mimeType: "application/pdf",
      sizeBytes: 128,
      sha256Hex: "0".repeat(64),
      s3Key: attachmentS3Key,
    });

    const { bell, runBell, control } = createHarnessControl();
    const controlSpy = spyOn(
      desktopRunnerRuntime,
      "getDesktopRunnerControl",
    ).mockReturnValue({ control, runBell });
    const desktop = await connectComputer({
      lastSeenOffsetMs: 20_000,
      harnesses: [
        {
          id: "claude-code",
          capabilities: ["completion", "completion_attachments"],
          approvalModes: ["ask"],
          modelId: "sonnet",
        },
        {
          id: "codex",
          capabilities: ["completion", "completion_attachments"],
          approvalModes: ["ask"],
          modelId: "gpt-5.4",
        },
      ],
    });
    const sessionRow = (
      await testDb
        .select({ sessionId: desktopRunners.sessionId })
        .from(desktopRunners)
        .where(eq(desktopRunners.desktopId, desktop.desktopId))
        .limit(1)
    ).at(0);
    const sessionId =
      sessionRow?.sessionId ?? panic("expected connected desktop sessionId");

    const db = asTestRaw<DesktopRunnerDb>(testDb);
    const safeDb = asTestRaw<SafeDb>(
      async (fn: (tx: TestDatabase) => Promise<unknown>) =>
        Result.ok(await fn(testDb)),
    );
    const allAccessibleMatters: readonly SafeId<"workspace">[] = [
      matterA,
      matterB,
      matterC,
    ];
    const plan: ChatConsultPlan = {
      workers: [
        {
          id: "worker-1",
          kind: "local",
          target: {
            kind: "local",
            harness: "claude-code",
            modelId: "sonnet",
          },
        },
        {
          id: "worker-2",
          kind: "local",
          target: {
            kind: "local",
            harness: "codex",
            modelId: "gpt-5.4",
          },
        },
      ],
      synthesizer: {
        kind: "local",
        target: {
          kind: "local",
          harness: "claude-code",
          modelId: "sonnet",
        },
        implicit: true,
      },
      localMode: CHAT_CONSULT_LOCAL_MODE.completion,
    };

    const makeAttemptProps = ({
      threadId,
      workspaceId,
      attachments,
      abortController,
    }: {
      threadId: SafeId<"chatThread">;
      workspaceId: SafeId<"workspace"> | null;
      attachments: {
        path: string;
        fileId: string;
        fileName: string;
        s3Key: string;
        source: "message";
      }[];
      abortController: AbortController;
    }) => ({
      abortController,
      abortSignal: abortController.signal,
      browse: undefined,
      chatTurnId: createSafeId<"chatTurn">(),
      externalMcpToolSource: undefined,
      handOverSignal: new AbortController().signal,
      historyNotice: null,
      modelAdmission: asTestRaw<ModelDispatchAdmission>({
        modelTier: "standard",
      }),
      onAttemptStarted: () => {},
      onContextNotice: () => {},
      onModelDispatched: () => {},
      organizationId: ids.orgA,
      parentRunId: undefined,
      promptCacheKey: "consult-matter-scope-test",
      resume: undefined,
      runId: `consult-run-${Bun.randomUUIDv7()}`,
      safeDb,
      scopedMatterIds: [],
      source: {
        type: "consult" as const,
        cloud: undefined,
        plan,
        participants: {
          attachments,
          localAgentsEnabled: true,
          readDesktopAIActionPolicy: async () => Result.ok("allow"),
        },
      },
      surfaces: {
        messages: guardProviderHistory({
          messages: SAMPLE_HISTORY,
          workspaceIds: [],
        }),
        system: guardModelSystemPrompt({
          system: "Consult system prompt",
          workspaceIds: [],
        }),
        systemLayers: asTestRaw<ChatSafePromptLayers>({
          organization: "",
          static: "Consult system prompt",
        }),
        tenantWorkspaceIds: allAccessibleMatters,
        tools: guardModelToolSchemas({ tools: [], workspaceIds: [] }),
      },
      thirdPartyBoundary: { type: "raw" as const },
      threadId,
      toolCallIds: new ToolCallIdLedger([]),
      turnBudget: createChatTurnBudget({
        budget: CHAT_TURN_BUDGET,
        owningMessage: undefined,
      }),
      userId: ids.userA1,
      workspaceId,
    });

    const waitForAssignedRuns = async (
      afterRunIds: ReadonlySet<string>,
      expectedCount: number,
    ) => {
      const readFound = async () =>
        (
          await testDb
            .select({
              runId: desktopRunnerRuns.runId,
              workspaceIds: desktopRunnerRuns.workspaceIds,
              state: desktopRunnerRuns.state,
              lostReason: desktopRunnerRuns.lostReason,
            })
            .from(desktopRunnerRuns)
            .where(eq(desktopRunnerRuns.desktopId, desktop.desktopId))
        ).filter((row) => !afterRunIds.has(row.runId));

      let found = await readFound();
      while (found.length < expectedCount) {
        await bell.next();
        found = await readFound();
      }
      return found;
    };

    try {
      // 1. Matter-scoped chat in A with history from B and attachment.
      const matterAbort = new AbortController();
      const matterChunks: unknown[] = [];
      const matterAttemptDone = (async () => {
        for await (const chunk of runConsultChatAttempt(
          makeAttemptProps({
            threadId: matterThreadId,
            workspaceId: matterA,
            attachments: [
              {
                path: "exhibit.pdf",
                fileId: attachmentFileId,
                fileName: "exhibit.pdf",
                s3Key: attachmentS3Key,
                source: "message",
              },
            ],
            abortController: matterAbort,
          }),
        )) {
          matterChunks.push(chunk);
        }
      })();

      const matterRuns = await waitForAssignedRuns(new Set(), 2);
      const matterRunIds = matterRuns.map((row) => row.runId);
      for (const runRow of matterRuns) {
        expect(new Set(runRow.workspaceIds)).toEqual(
          new Set([matterA, matterB]),
        );
        expect(runRow.workspaceIds).not.toContain(matterC);
      }

      // Losing unrelated matter C must NOT end the runs or block sending.
      await testDb
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, matterC),
            eq(workspaceMembers.userId, ids.userA1),
          ),
        );
      const afterLosingC = await db.transaction(
        async (tx) =>
          await endRunsWithoutMatters(tx, {
            owner: { userId: ids.userA1, organizationId: ids.orgA },
            now: new Date(clock.now()),
          }),
      );
      for (const runId of matterRunIds) {
        expect(afterLosingC.runIds).not.toContain(runId);
      }
      const sendAfterC = await markRunStartsSending(db, {
        binding: desktop,
        sessionId,
        runIds: matterRunIds,
        now: new Date(clock.now()),
      });
      expect(sendAfterC).toEqual({
        type: "current",
        open: new Set(matterRunIds),
      });

      // Losing history matter B blocks run.start / attachment link signing
      // immediately and ends the open completion runs as access_removed.
      await testDb
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, matterB),
            eq(workspaceMembers.userId, ids.userA1),
          ),
        );
      const sendAfterB = await markRunStartsSending(db, {
        binding: desktop,
        sessionId,
        runIds: matterRunIds,
        now: new Date(clock.now()),
      });
      expect(sendAfterB.type).toBe("current");
      if (sendAfterB.type === "current") {
        for (const runId of matterRunIds) {
          expect(sendAfterB.open.has(runId)).toBe(false);
        }
      }

      const afterLosingB = await db.transaction(
        async (tx) =>
          await endRunsWithoutMatters(tx, {
            owner: { userId: ids.userA1, organizationId: ids.orgA },
            now: new Date(clock.now()),
          }),
      );
      for (const runId of matterRunIds) {
        expect(afterLosingB.runIds).toContain(runId);
        runBell.ring(runId);
      }

      await matterAttemptDone;
      for (const runId of matterRunIds) {
        const endedRow = (
          await testDb
            .select({
              state: desktopRunnerRuns.state,
              lostReason: desktopRunnerRuns.lostReason,
            })
            .from(desktopRunnerRuns)
            .where(eq(desktopRunnerRuns.runId, runId))
            .limit(1)
        ).at(0);
        expect(endedRow).toEqual({
          state: "lost",
          lostReason: "access_removed",
        });
      }

      let workerActivity: ReturnType<typeof parseChatConsultActivityContent> =
        null;
      for (const chunk of matterChunks) {
        if (
          typeof chunk === "object" &&
          chunk !== null &&
          "type" in chunk &&
          chunk.type === EventType.ACTIVITY_SNAPSHOT &&
          "content" in chunk
        ) {
          const parsed = parseChatConsultActivityContent(chunk.content);
          if (parsed !== null) {
            workerActivity = parsed;
          }
        }
      }
      expect(workerActivity?.workers.at(0)).toMatchObject({
        status: CHAT_CONSULT_WORKER_STATUS.error,
        errorCode: CHAT_CONSULT_ERROR_CODE.entitlementDenied,
      });

      // 2. Personal chat without a matter keeps workspaceIds = [] even though
      // surfaces.tenantWorkspaceIds lists all accessible matters.
      const personalAbort = new AbortController();
      const personalServer = serveComputer({
        binding: desktop,
        runBell,
        bell,
        behaviourFor: () => ({
          type: "stream_answer",
          chunks: ["Personal answer"],
        }),
      });
      try {
        const personalAttemptDone = (async () => {
          for await (const _chunk of runConsultChatAttempt(
            makeAttemptProps({
              threadId: personalThreadId,
              workspaceId: null,
              attachments: [],
              abortController: personalAbort,
            }),
          )) {
            // drain
          }
        })();
        const personalRuns = await waitForAssignedRuns(
          new Set(matterRunIds),
          2,
        );
        for (const runRow of personalRuns) {
          expect(runRow.workspaceIds).toEqual([]);
        }
        await personalAttemptDone;
      } finally {
        await personalServer.stop();
      }
    } finally {
      controlSpy.mockRestore();
      await disconnectComputer(desktop.desktopId);
    }
  });
});
