import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  type HarnessEvent,
  harnessEventsToChunks,
  harnessSessionId,
  type HarnessToolCall,
} from "@stll/agent-engine";
import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";
import {
  CHAT_TURN_STEERING,
  type ChatTurnSteering,
} from "@stll/api-contract/chat-send-intent";
import {
  DESKTOP_RUNNER_DESKTOP_MESSAGE,
  desktopRunnerDesktopMessageSchema,
} from "@stll/api-contract/desktop-runner";

import { createLocalChatRun } from "@/api/handlers/chat/local-run-chunks";
import type { LocalRunContext } from "@/api/handlers/chat/local-run-chunks";
import { toSafeId } from "@/api/lib/branded-types";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { askedHashesOf } from "@/api/lib/desktop-runner/asked-calls";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import { maskRunMessage } from "@/api/lib/desktop-runner/run-output-mask";
import type {
  DesktopRunnerRunView,
  RunOwner,
  StoredRunEvent,
} from "@/api/lib/desktop-runner/store";

export const RUNNER_RUN_ID = "0198c0de-0000-7000-8000-000000000001";
export const REQUEST_ID = "0198c0de-0000-7000-8000-000000000002";
export const THREAD_ID = toSafeId<"chatThread">("thread_bound");
export const TURN_ID = toSafeId<"chatTurn">("turn_bound");
const DESTINATION = {
  desktopId: "0198c0de-0000-7000-8000-000000000003",
  harness: "codex",
  harnessVersion: "1.0.0",
  model: "local-model",
  reasoningEffort: null,
  approvals: "ask",
  linkedFolderId: null,
} as const;

/** The chunks the desktop's own mapper makes of a harness turn. */
export const harnessChunks = async (events: HarnessEvent[]) => {
  let generated = 0;
  const chunks: StreamChunk[] = [];
  for await (const chunk of harnessEventsToChunks(
    (async function* () {
      yield* events;
    })(),
    {
      harness: "codex",
      model: DESTINATION.model,
      runId: RUNNER_RUN_ID,
      threadId: "desktop-thread",
      workspaceDir: "/workspace",
      generateId: () => {
        generated += 1;
        return `generated-${String(generated)}`;
      },
      now: () => 0,
    },
  )) {
    chunks.push(chunk);
  }
  return chunks;
};

/** The chunk that announces a request: the run asks and may go on. */
export const isAsk = (chunk: StreamChunk) =>
  chunk.type === EventType.RUN_FINISHED && chunk.outcome?.type === "interrupt";

/**
 * The member's computer as the turn reads it: the run's stored messages, its
 * state as the runner gateway keeps it, and the commands the turn queued.
 */
export const createComputer = () => {
  const runBell = createLocalRunBell();
  const stored: StoredRunEvent[] = [];
  const queued = { interrupts: 0 };
  let state: DesktopRunnerRunView["state"] = "running";
  /** Whether the run's harness last reported `steer`. */
  let steering: ChatTurnSteering = CHAT_TURN_STEERING.notSteerable;
  let chatReadSeq = 0;
  let outcome: DesktopRunnerRunView["outcome"] = null;
  let rejectReason: DesktopRunnerRunView["rejectReason"] = null;
  /** The text each steer handed the run, as the API queued it. */
  const inputs = new Map<string, string>();
  /** What the turn made of the run's steer reports, in order. */
  const steerSettles: [string, "taken" | "refused"][] = [];
  let steerSettled = Promise.withResolvers<undefined>();
  let steerGate: Promise<undefined> = Promise.resolve(undefined);
  const store = (message: (seq: number) => Record<string, unknown>) => {
    const seq = stored.length + 1;
    const event = { seq, message: { ...message(seq), runId: RUNNER_RUN_ID } };
    stored.push(event);
    runBell.ring(RUNNER_RUN_ID);
    return event;
  };
  let openDocument: ChatLocalRunDocument | null = null;
  const documentCalls: string[] = [];
  const askedCalls: Parameters<
    LocalRunContext["control"]["recordAskedCall"]
  >[0][] = [];
  const control: LocalRunContext["control"] = {
    pickDesktop: async () =>
      Result.ok({
        type: "available",
        desktopId: DESTINATION.desktopId,
        harness: {
          id: DESTINATION.harness,
          state: "ready",
          version: DESTINATION.harnessVersion,
          capabilities: [],
          approvalModes: [DESTINATION.approvals],
          models: [
            { id: DESTINATION.model, label: "Local", reasoningEfforts: [] },
          ],
        },
        linkedFolders: [],
        approvedFolderIds: [],
        agentPermissionTypes: [],
      }),
    readChatRunSession: async () => Result.ok({ type: "fresh" }),
    startRun: async (input) => {
      openDocument = input.openDocument ?? openDocument;
      return Result.ok({ type: "assigned", runId: RUNNER_RUN_ID });
    },
    readRunDocument: async () => Result.ok(openDocument),
    listOpenDocumentCalls: async () => Result.ok([...documentCalls]),
    readEvents: async ({ afterSeq }) =>
      Result.ok({
        items: stored.filter(({ seq }) => seq > afterSeq),
        nextAfterSeq: null,
      }),
    readRun: async () =>
      Result.ok({
        runId: RUNNER_RUN_ID,
        desktopId: DESTINATION.desktopId,
        harness: DESTINATION.harness,
        harnessVersion: DESTINATION.harnessVersion,
        state,
        outcome,
        rejectReason,
        harnessSessionId: null,
        ackSeq: stored.length,
        leaseExpiresAt: new Date(0),
        createdAt: new Date(0),
        deliveredAt: new Date(0),
        lostReason: null,
        acceptedAt: new Date(0),
      }),
    answerApproval: async () => Result.ok({ type: "queued" }),
    interruptRun: async () => {
      queued.interrupts += 1;
      return Result.ok({ type: "queued" });
    },
    recordChatReadSeq: async ({ seq }) => {
      chatReadSeq = seq;
      return Result.ok(undefined);
    },
    readHandedOverChatRun: async () =>
      Result.ok({
        runId: RUNNER_RUN_ID,
        harness: DESTINATION.harness,
        chatReadSeq,
      }),
    recordAskedCall: async (asked) => {
      askedCalls.push(asked);
      return Result.ok(undefined);
    },
    pairAppCall: async () => panic("No app call is reported here"),
    readRunOutputFile: async () => panic("No output file is reported here"),
    readRunInputText: async ({ inputId }) =>
      Result.ok(inputs.get(inputId) ?? null),
    readChatTurnSteering: async () =>
      await Promise.resolve(Result.ok(steering)),
  };
  const context: LocalRunContext = {
    control,
    steeredQueue: {
      settle: async (inputId, report) => {
        steerSettles.push([inputId, report]);
        steerSettled.resolve(undefined);
        await steerGate;
        return Result.ok(undefined);
      },
    },
    runBell,
    owner: {
      userId: toSafeId<"user">("user_bound"),
      organizationId: toSafeId<"organization">("org_bound"),
    },
    chatThreadId: THREAD_ID,
    workspaceIds: [],
    mcp: { serverName: "stella", url: "https://stella.test/mcp" },
    // Every change rings; the poll only bounds a missed ring.
    pollMs: 20,
  };
  return {
    context,
    /** The stella calls recorded for the approval cards. */
    askedCalls,
    queued,
    chatReadSeq: () => chatReadSeq,
    steerSettles,
    /** The API handed the run steer `inputId` with `text`. */
    handInput: (inputId: string, text: string) => {
      inputs.set(inputId, text);
    },
    /** Hold the turn's next steer report until `release`. */
    holdSteers: () => {
      const gate = Promise.withResolvers<undefined>();
      steerGate = gate.promise;
      steerSettled = Promise.withResolvers<undefined>();
      return {
        reached: steerSettled.promise,
        release: () => gate.resolve(undefined),
      };
    },
    /** The run's harness now reports `steer`, or no longer does. */
    reportSteering: (next: ChatTurnSteering) => {
      steering = next;
    },
    /** Where a released reader stopped, as its release records it. */
    releaseAt: (seq: number) => {
      chatReadSeq = seq;
    },
    events: (chunks: readonly StreamChunk[]) => {
      for (const chunk of chunks) {
        store((seq) => ({
          type: DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent,
          seq,
          chunk,
        }));
      }
    },
    /** `events`, stored as the gateway stores them: masked, with what they ask. */
    gatewayEvents: async (chunks: readonly StreamChunk[]) => {
      for (const chunk of chunks) {
        const message = v.parse(desktopRunnerDesktopMessageSchema, {
          type: DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent,
          runId: RUNNER_RUN_ID,
          seq: stored.length + 1,
          chunk,
        });
        if (message.type !== DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent) {
          panic("An event reads as another message");
        }
        const askedHashes = await askedHashesOf(
          context.owner.organizationId,
          message,
        );
        store(() => ({
          ...maskRunMessage(message),
          ...(askedHashes === null ? {} : { askedHashes }),
        }));
      }
    },
    approvalRequest: () => {
      store((seq) => ({
        type: DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest,
        seq,
        requestId: REQUEST_ID,
        kind: "command",
        summary: "Run the test suite",
      }));
    },
    finish: (
      ending: NonNullable<DesktopRunnerRunView["outcome"]> = "completed",
    ) => {
      state = "finished";
      outcome = ending;
      store((seq) => ({
        type: DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished,
        seq,
        outcome: ending,
        harnessSessionId: null,
      }));
    },
    /** The run asks for a change to its open document. */
    askForChange: (callId: string) => {
      documentCalls.push(callId);
      runBell.ring(RUNNER_RUN_ID);
    },
    /** What the run's row says its document is. */
    bindDocument: (document: ChatLocalRunDocument) => {
      openDocument = document;
    },
    /** What the gateway's sweep does to the run's row. */
    moveTo: (next: DesktopRunnerRunView["state"]) => {
      state = next;
      runBell.ring(RUNNER_RUN_ID);
    },
    /** The computer refused the run with `reason`. */
    reject: (reason: NonNullable<DesktopRunnerRunView["rejectReason"]>) => {
      state = "rejected";
      rejectReason = reason;
      runBell.ring(RUNNER_RUN_ID);
    },
  };
};

export const localSource =
  (
    computer: ReturnType<typeof createComputer>,
    onAnswer?: (runId: string) => void,
  ) =>
  (abortSignal: AbortSignal, handOverSignal = new AbortController().signal) =>
    createLocalChatRun(computer.context, {
      type: "start",
      browserSiteGrants: [],
      agentPermissions: { limit: "none", stored: [] },
      target: {
        kind: "local",
        harness: DESTINATION.harness,
        model: DESTINATION.model,
        approvals: DESTINATION.approvals,
        reasoningEffort: DESTINATION.reasoningEffort,
      },
      network: { mode: "open" },
      auditNetworkRefusal: async () => {
        await Promise.resolve();
      },
    }).stream({
      ...(onAnswer ? { onAnswer } : {}),
      chatRunId: "chat-run-bound",
      chatTurnId: TURN_ID,
      messages: [],
      instructions: "You are stella.",
      resume: undefined,
      abortSignal,
      handOverSignal,
      historyTrimmed: false,
    });

/** The turn's run as a task that adopted the turn reads it on. */
export const adoptedSource =
  (
    computer: ReturnType<typeof createComputer>,
    onAnswer?: (runId: string) => void,
  ) =>
  (abortSignal: AbortSignal, handOverSignal = new AbortController().signal) =>
    createLocalChatRun(computer.context, {
      type: "adopt",
      harness: DESTINATION.harness,
    }).stream({
      ...(onAnswer ? { onAnswer } : {}),
      chatRunId: "chat-run-bound",
      chatTurnId: TURN_ID,
      messages: [],
      instructions: "You are stella.",
      resume: undefined,
      abortSignal,
      handOverSignal,
      historyTrimmed: false,
    });

type AskOptions = {
  kind?: "mcp_tool" | "command";
  opened?: boolean;
  requestId?: string;
};

/** What a computer reports whose harness asks about `toolCall`, offering every answer. */
export const askingChunks = async (
  toolCall: { name: string; input: unknown },
  {
    kind = "mcp_tool",
    opened = true,
    requestId = Bun.randomUUIDv7(),
  }: AskOptions = {},
) => {
  const asked: HarnessToolCall = {
    id: "call-1",
    ...toolCall,
    ...(toolCall.name.startsWith("mcp__other__") ? {} : { servedBy: "stella" }),
  };
  const events: HarnessEvent[] = [
    {
      type: "session.started",
      sessionId: harnessSessionId("session-grant"),
      continuation: { type: "fresh" },
    },
    { type: "tool.started", toolCall: asked },
    {
      type: "approval.requested",
      request: {
        requestId,
        kind,
        toolCall: asked,
        paths: [],
        fields: [],
        grants: [],
        lasting: null,
        toolNamedBy: "harness",
        reason: null,
        options: [
          { id: "accept", decision: "approve" },
          { id: "acceptForSession", decision: "approve_for_session" },
          { id: "decline", decision: "deny" },
        ],
      },
    },
    { type: "turn.completed", usage: null, boundary: null },
  ];
  return (await harnessChunks(events)).filter(
    ({ type }) => opened || type !== EventType.TOOL_CALL_START,
  );
};

/** A computer that asks so, and the position its question has among the events. */
export const askingComputer = async (
  toolCall: Parameters<typeof askingChunks>[0],
  { owner, ...asked }: AskOptions & { owner?: RunOwner } = {},
) => {
  const computer = createComputer();
  if (owner !== undefined) {
    computer.context.owner = owner;
  }
  const chunks = await askingChunks(toolCall, asked);
  await computer.gatewayEvents(chunks);
  computer.finish();
  return { computer, askedAt: chunks.findIndex(isAsk) + 1 };
};

/** Every chunk the turn sent the member's chat. */
export const readTurn = async (source: AsyncIterable<PublicStreamChunk>) => {
  const chunks: PublicStreamChunk[] = [];
  for await (const chunk of source) {
    chunks.push(chunk);
  }
  return chunks;
};
