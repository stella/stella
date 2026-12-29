import { RUN_CANCEL_REASON, toServerSentEventsResponse } from "@tanstack/ai";
import type { StreamChunk, StreamDurability } from "@tanstack/ai";
import { panic, Result, TaggedError } from "better-result";

import type { AIProvider } from "@stll/ai-catalog";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { memberWaitsOf } from "@stll/api-contract/chat-member-wait";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_RUN_TARGET_KIND,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { TimeoutError } from "@stll/concurrency/with-timeout";

import type { SafeDb } from "@/api/db/safe-db-types";
import { reportDeliveryFailuresByKind } from "@/api/handlers/chat/chat-delivery-failure";
import { persistFailedChatTurn } from "@/api/handlers/chat/chat-message-persistence";
import type { PersistMessageProps } from "@/api/handlers/chat/chat-message-persistence";
import {
  AI_ERROR_FAILURE_CODE,
  AI_ERROR_RETRYABLE,
  CHAT_METERED_PROVIDER_TIMEOUT_MS,
  ChatTurnNotOwnedError,
  readChatTurnExecutionStanding,
  renewChatTurnExecutionLease,
} from "@/api/handlers/chat/chat-turn-persistence";
import type { ChatTurnExecution } from "@/api/handlers/chat/chat-turn-persistence";
import {
  CHAT_TURN_OWNER_LOST_REASON,
  CHAT_TURN_PRODUCTION_FAILED_REASON,
  isCutByStopOrOwnerLoss,
} from "@/api/handlers/chat/chat-turn-run-cut";
import { NO_UNSTARTED_APPROVALS } from "@/api/handlers/chat/chat-turn-settlement";
import type { UnstartedApprovals } from "@/api/handlers/chat/chat-turn-settlement";
import type { ChatTurnFailureCode } from "@/api/handlers/chat/chat-turn-state";
import { ResumedAnswers } from "@/api/handlers/chat/resumed-answers";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import type {
  ChatTurnOutcome,
  PersistableChatMessage,
} from "@/api/handlers/chat/types";
import type { AIErrorKind } from "@/api/lib/ai-error";
import { detached } from "@/api/lib/analytics/capture";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { readChatSenderAccess } from "@/api/lib/chat/chat-sender-access";
import type { ChatTurnSender } from "@/api/lib/chat/chat-sender-access";
import { ringChatTurnAdopters } from "@/api/lib/chat/chat-turn-handover-doorbell";
import type { ReleasedChatTurn } from "@/api/lib/chat/chat-turn-handover-doorbell";
import { ChatRunLogRefusedError } from "@/api/lib/chat/run-log-refusal";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { emitChatTurnSettlementMetric } from "@/api/lib/observability/request-metrics";
import type { ExecutionAdmission } from "@/api/lib/rate-limit/execution-admission";
import { withSseHeartbeat } from "@/api/lib/sse";
import type { SseStreamBinding } from "@/api/lib/sse";
import { abortControllerFromSignal } from "@/api/lib/tanstack-ai-generate";
import { withTimeout } from "@/api/lib/with-timeout";

// Delivery is ephemeral; a stalled viewer must not hold a running turn's lease.
const CHAT_TURN_DELIVERY_BUFFER_BYTES = 1024 * 1024;
const CHAT_TURN_DELIVERY_CHUNK_BYTES = 64 * 1024;
const CHAT_TURN_DELIVERY_STALL_TIMEOUT_MS = 5000;
const DELIVERY_FAILED_SINK = failureSink({
  event: "chat.turn.delivery_failed",
  expected: [],
});

class ChatTurnDeliveryOverflow extends TaggedError("ChatTurnDeliveryOverflow")<{
  message: string;
}> {}

/** Bound queued bytes and wait for consumer demand before writing more.
 *  A stalled connection detaches after a bounded wait; draining then continues
 *  so delivery cannot indefinitely prevent the owned turn from settling. */
const eagerlyDeliverTurn = (
  response: Response,
  onDeliveryStalled: (() => void) | undefined,
): Response => {
  const upstream = response.body;
  if (upstream === null) {
    return panic("A chat turn response has no stream");
  }
  let delivery: "open" | "cancelled" | "overflowed" = "open";
  // Cancellation can change delivery while the drain is suspended.
  const isDeliveryOpen = () => delivery === "open";
  let room = Promise.withResolvers<undefined>();
  const source: {
    current:
      | { status: "closed" }
      | {
          status: "reading";
          reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "cancel">;
        };
  } = { current: { status: "closed" } };
  const body = new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        const drain = async () => {
          const reader = upstream.getReader();
          try {
            source.current = { status: "reading", reader };
            const drained = await Result.tryPromise(async () => {
              while (delivery !== "cancelled") {
                const next = await reader.read();
                if (next.done) {
                  if (delivery === "open") {
                    controller.close();
                  }
                  return;
                }
                if (delivery !== "open") {
                  continue;
                }
                if (!(next.value instanceof Uint8Array)) {
                  panic("A chat response stream emitted a non-byte chunk");
                }
                let offset = 0;
                while (offset < next.value.byteLength && isDeliveryOpen()) {
                  const available = controller.desiredSize ?? 0;
                  if (available <= 0) {
                    // Only consumer pull (or cancellation) releases this wait.
                    // Microtask yields cannot give a socket room to drain.
                    const pulled = room.promise;
                    const ready = await Result.tryPromise({
                      try: async () =>
                        await withTimeout(async () => await pulled, {
                          label: "Chat delivery backpressure",
                          timeoutMs: CHAT_TURN_DELIVERY_STALL_TIMEOUT_MS,
                        }),
                      catch: (error) => error,
                    });
                    if (!isDeliveryOpen()) {
                      break;
                    }
                    if (Result.isError(ready)) {
                      if (!(ready.error instanceof TimeoutError)) {
                        panic(
                          "The chat delivery room wait failed",
                          ready.error,
                        );
                      }
                      delivery = "overflowed";
                      onDeliveryStalled?.();
                      controller.error(
                        new ChatTurnDeliveryOverflow({
                          message:
                            "Chat delivery exceeded its buffer; reload the stored turn",
                        }),
                      );
                      // Cancelling fresh durable delivery detaches its pump;
                      // the producer continues into the log without queueing
                      // bytes for a viewer that can no longer consume them.
                      await reader.cancel();
                      return;
                    }
                    continue;
                  }
                  const piece = next.value.subarray(
                    offset,
                    offset +
                      Math.min(CHAT_TURN_DELIVERY_CHUNK_BYTES, available),
                  );
                  controller.enqueue(piece);
                  offset += piece.byteLength;
                }
              }
            });
            if (Result.isError(drained)) {
              const { error } = drained;
              if (delivery === "open") {
                controller.error(error);
              } else {
                observeFailure(error, { sink: DELIVERY_FAILED_SINK });
              }
            }
          } finally {
            reader.releaseLock();
            source.current = { status: "closed" };
          }
        };
        // loss-ok: this feeds one open response; a reader whose response breaks
        // off reads the turn from its stored log
        detached(async () => drain(), "chat-turn-run.delivery");
      },
      pull: () => {
        room.resolve(undefined);
        room = Promise.withResolvers<undefined>();
      },
      cancel: async (reason) => {
        delivery = "cancelled";
        room.resolve(undefined);
        if (source.current.status === "reading") {
          await source.current.reader.cancel(reason);
        }
      },
    },
    new ByteLengthQueuingStrategy({
      highWaterMark: CHAT_TURN_DELIVERY_BUFFER_BYTES,
    }),
  );
  return new Response(body, response);
};

// A turn's run: the part of a turn that starts at provider dispatch and ends
// with the turn's stored outcome. The request that claimed the turn hands it
// over once, and from then on the run is the turn's only owner. Nothing it
// holds belongs to that request: it keeps its own clock, holds its lease by a
// heartbeat, learns of a stop through this process or that heartbeat, and
// stores its outcome exactly once, whether or not anyone still reads its
// response.

type ChatTurnRunHeartbeat = {
  /**
   * How often the run looks at its turn row: the latency bound of a stop
   * recorded on another instance. A stop reaching this instance aborts at
   * once.
   */
  intervalMs: number;
  /** Every how many beats the run renews its lease instead of only reading. */
  renewEvery: number;
  /**
   * How long a beat waits for its sender's access. Beats run one after the
   * other, so a read without an answer must not hold back the next renewal.
   */
  accessTimeoutMs?: number;
};

/**
 * Renewing every 20 s keeps the lease (`CHAT_TURN_RUN_LEASE_MS`, 60 s) alive
 * across two failed renewals before a live owner could lose it.
 */
const CHAT_TURN_RUN_HEARTBEAT = {
  intervalMs: 5000,
  renewEvery: 4,
  accessTimeoutMs: 2000,
} as const satisfies ChatTurnRunHeartbeat;

const DURABILITY_FAILED_SINK = failureSink({
  event: "chat.turn.durability_failed",
  expected: [],
});
const HEARTBEAT_FAILED_SINK = failureSink({
  event: "chat.turn.stop_poll_failed",
  expected: [],
});
const SETTLEMENT_FAILED_SINK = failureSink({
  event: "chat.turn.failure_settlement_failed",
  expected: [],
});
const CONNECTOR_CLOSE_FAILED_SINK = failureSink({
  event: "chat.turn.connector_close_failed",
  expected: [],
});
/** A release could not be stored; the turn fails here instead. */
const HAND_OVER_FAILED_SINK = failureSink({
  event: "chat.turn.hand_over_failed",
  expected: [],
});

/**
 * How long one run may take to hand its turn over while its process stops:
 * the reader's current event, its read position, the log drained, the
 * release written. Runs hand over in parallel inside the process's stop
 * budget (`WORKER_SHUTDOWN_TIMEOUT_MS`, 10 s), which itself sits inside the
 * platform's 30 s between the stop signal and the kill.
 */
export const CHAT_TURN_HAND_OVER_BUDGET_MS = 5000;

/** How a stopping process gives up the turns it owns. */
export type ChatTurnRelinquishment =
  /** Every run stores what it has as `owner-lost`. */
  | { type: "end" }
  /**
   * A run whose turn runs on a computer releases it to another task within
   * `budgetMs`, or is left running for the reaper; any other run ends as
   * `owner-lost`.
   */
  | { type: "hand-over"; budgetMs: number };

/** The relinquishment the server setting asks for. */
export const chatTurnRelinquishmentOf = (
  handOver: boolean,
): ChatTurnRelinquishment =>
  handOver
    ? { type: "hand-over", budgetMs: CHAT_TURN_HAND_OVER_BUDGET_MS }
    : { type: "end" };

/**
 * Whether a run bound by `bound` can hand its turn over. A computer's run
 * goes on without this process, and the turn's reader moves to another
 * task; a provider request is held open by this process and cannot move.
 */
const handsOverUnder = (bound: ChatTurnRunBound): boolean => {
  switch (bound.type) {
    case "provider-deadline":
      return false;
    case "computer-liveness":
      return true;
    default:
      bound satisfies never;
      return panic("Unhandled chat turn run bound");
  }
};

/**
 * What ends a run by elapsed time alone, by where its turn runs.
 *
 * A turn stella's own model answers makes a metered provider request from
 * this process, and the deadline bounds that request. A turn a member's
 * computer answers makes none: the harness there talks to its own provider,
 * works for as long as its task takes and may wait on the member. Such a run
 * ends by the member's stop or by its computer's liveness: the runner gateway
 * ends a run whose computer did not take it, or stayed away, as lost
 * (`expireAbandonedRuns`), and the turn reading it fails with that reason.
 */
type ChatTurnRunBound =
  | { type: "provider-deadline"; deadlineMs: number }
  | { type: "computer-liveness" };

/** The bound of a turn that runs on `runsOn`; a new place must name its own. */
export const chatTurnRunBoundOf = (
  runsOn: ChatRunTarget["kind"],
): ChatTurnRunBound => {
  switch (runsOn) {
    case CHAT_RUN_TARGET_KIND.cloud:
      return {
        type: "provider-deadline",
        deadlineMs: CHAT_METERED_PROVIDER_TIMEOUT_MS,
      };
    case CHAT_RUN_TARGET_KIND.local:
      return { type: "computer-liveness" };
    default:
      runsOn satisfies never;
      return panic(`Unhandled run target: ${String(runsOn)}`);
  }
};

/**
 * How long a settled run's source may take to close before its admission is
 * released anyway. A local run's source only stops reading its run's events.
 */
const LOCAL_RUN_SOURCE_CLOSE_TIMEOUT_MS = 60 * 1000;

const sourceCloseTimeoutMs = (bound: ChatTurnRunBound): number => {
  switch (bound.type) {
    case "provider-deadline":
      // Cleanup gets the provider request's own time budget.
      return bound.deadlineMs;
    case "computer-liveness":
      return LOCAL_RUN_SOURCE_CLOSE_TIMEOUT_MS;
    default:
      bound satisfies never;
      return panic("Unhandled chat turn run bound");
  }
};

/** The boundary a turn's provider input crosses, by the mode it was sent in. */
export const CHAT_TURN_BOUNDARY_MODE = {
  anonymized: "anonymized",
  rawOverride: "raw",
} as const satisfies Record<ChatSendMode, ChatThirdPartyBoundary["type"]>;

/** What a turn's settlement is counted under. */
export type ChatTurnObservation = {
  mode: ChatThirdPartyBoundary["type"];
  /** `none` until the turn's model is resolved. */
  provider: AIProvider | "none";
};

/**
 * Count one turn this process settled, by outcome, boundary mode and
 * provider. A turn another owner or the reaper settled is never counted here.
 */
export const countChatTurnSettlement = (
  observation: ChatTurnObservation,
  outcome: ChatTurnOutcome["type"],
  failureCode: ChatTurnFailureCode | null,
): void => {
  emitChatTurnSettlementMetric({
    failureCode,
    mode: observation.mode,
    outcome,
    provider: observation.provider,
  });
};

/**
 * What a run's persistence left on the turn row: the outcome it stored, which
 * a stop that won the race may have turned into `cancelled`, nothing,
 * because another execution or the reaper settled the turn first or the chat
 * is gone with it, or the failure the run stored instead (`fail`) because the
 * outcome could not be.
 * Only a stored outcome is counted here, so the count matches the durable
 * row; `fail` counts its own.
 */
export type ChatTurnStoredSettlement =
  | { type: "stored"; outcome: ChatTurnOutcome }
  | { type: "not-owned" }
  /** The chat was deleted, or is no longer the sender's to write. */
  | { type: "chat-gone" }
  | { type: "failed-instead" }
  /** Released to another task, which settles the turn. */
  | { type: "handed-over" };

/** What storing a released turn's answer so far left. */
export type ReleasedTurnPersistence =
  | { type: "handed-over"; turn: ReleasedChatTurn }
  /** The turn ended instead: by the member's stop, or by another owner. */
  | { type: "ended"; settlement: ChatTurnStoredSettlement };

/** The turn a run produces for, and what storing its failure needs. */
type ChatTurnRunOwner = {
  flushSearchRepairs: PersistMessageProps["flushSearchRepairs"];
  execution: ChatTurnExecution;
  owningAssistantMessage: PersistableChatMessage | undefined;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  sender: ChatTurnSender;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

/** Connector clients the run's tools talk through. */
type ChatTurnRunConnectors = { close: () => void | Promise<void> };

/** What cuts a run's producer short. */
type ChatTurnRunControl = {
  /** The run's own abort: its deadline if it has one, a stop, or ownership loss. */
  abortController: AbortController;
  /** The SDK provider also stops on admission loss without ending the transport. */
  providerAbortController: AbortController;
  /**
   * The deadline alone, which tells a timeout from the other causes. It never
   * fires for a run its computer's liveness bounds.
   */
  deadlineSignal: AbortSignal;
  /**
   * The run's release to another task (`handOver`): no cut, so nothing
   * reading it stops the computer.
   */
  handOverSignal: AbortSignal;
  /** Execution admission cancellation; durable ownership keeps its own fence. */
  admissionSignal?: AbortSignal;
};

type ChatTurnRunOptions = {
  admission?: ExecutionAdmission | undefined;
  /**
   * A continuation's turn as it awaited the member before accepting it, and
   * the answers it resumed with, which returning to that checkpoint takes
   * back.
   */
  continuation?:
    { answers: ResumedAnswers; checkpoint: PersistableChatMessage } | undefined;
  /** Closed by the run when it never produces; a producing run's agent
   *  loop closes them when it ends. */
  connectors: ChatTurnRunConnectors | undefined;
  /** What ends the run by time alone. It takes no signal, so nothing tied to
   *  the claiming request can end it. */
  bound: ChatTurnRunBound;
  /** The clock of a deadline; a test fires its own signal instead of waiting. */
  createDeadlineSignal?: ((deadlineMs: number) => AbortSignal) | undefined;
  /** Same cleanup deadline in production; injectable clock for settlement tests. */
  waitForUpstream?: typeof withTimeout | undefined;
  heartbeat?: ChatTurnRunHeartbeat | undefined;
  /** The boundary mode the run's settlement is counted under. */
  mode: ChatTurnObservation["mode"];
  onDeliveryStalled?: (() => void) | undefined;
  owner: ChatTurnRunOwner;
  /** Who tracks the run; the process by default. */
  ownership?: ChatTurnOwnership | undefined;
};

/** A run's heartbeat: stopped at once, idle once its last beat is over. */
type ChatTurnRunHeartbeatHandle = {
  /** Resolves once no beat is reading the turn any more. */
  idle: () => Promise<void>;
  /** No beat starts from now on. */
  stop: () => void;
};

/**
 * Where a run stands: handed its turn and not yet producing (`ready`),
 * producing under its heartbeat, or over.
 */
type ChatTurnRunState =
  | { status: "ready" }
  | { status: "producing"; heartbeat: ChatTurnRunHeartbeatHandle }
  | { status: "settled" };

/**
 * Whether the run's turn has its outcome stored: the run's own, its failure,
 * or the outcome of whoever settled the turn after taking it over. Only an
 * unstored turn is left to the reaper.
 */
type ChatTurnRunEnd = "stored" | "unstored";

type ChatTurnClaim = { execution: ChatTurnExecution; safeDb: SafeDb };

/**
 * What a process owns of chat turns: the runs handed a turn and not yet over,
 * by execution id, the turns a send has claimed but not yet handed to a run,
 * and the work a turn left running once it ended (its follow-ups). The
 * process has one (`processChatTurnOwnership`); a test gives its runs their
 * own.
 */
export class ChatTurnOwnership {
  private readonly liveRuns = new Map<string, ChatTurnRun>();
  private readonly claims = new Set<ChatTurnClaim>();
  private readonly followUps = new Set<Promise<unknown>>();
  private relinquishing = false;
  private changed = Promise.withResolvers<undefined>();

  /** The live run `executionId` names, if this owner has one. */
  run(executionId: string): ChatTurnRun | undefined {
    return this.liveRuns.get(executionId);
  }

  /** The runs that are not over. */
  openRuns(): ChatTurnRun[] {
    return [...this.liveRuns.values()];
  }

  /** Track `run`; while relinquishing, it is cut short at once. */
  adopt(run: ChatTurnRun): void {
    this.liveRuns.set(run.execution.executionId, run);
    this.noteChange();
    if (this.relinquishing) {
      // recovered-by: chat.reapOwnerlessTurns
      detached(
        async () => run.relinquish(),
        "chat-turn-run.relinquish-late-run",
      );
    }
  }

  /** Stop tracking `run`, which is over. */
  release(run: ChatTurnRun): void {
    if (this.liveRuns.delete(run.execution.executionId)) {
      this.noteChange();
    }
  }

  /**
   * Track `work`, which runs past the end of the turn that started it: a
   * process giving up its turns waits for it before its database goes away.
   * Returns `work` for the caller to detach under its own label.
   */
  async followUp<T>(work: Promise<T>): Promise<T> {
    const tracked: Promise<unknown> = Promise.allSettled([work]).finally(() => {
      this.followUps.delete(tracked);
    });
    this.followUps.add(tracked);
    return await work;
  }

  /**
   * Record a turn a send has claimed and still prepares, so relinquishing
   * finds it. Call the returned function once the send no longer holds it.
   */
  holdClaim(claim: ChatTurnClaim): () => void {
    this.claims.add(claim);
    return () => {
      if (this.claims.delete(claim)) {
        this.noteChange();
      }
    };
  }

  /**
   * Give up every turn owned here, for a process that is stopping, as
   * `relinquishment` says (`ChatTurnRun.giveUp`): each run is cut short and
   * stores what it has as `owner-lost`, or releases its turn to another task,
   * so none waits out its lease; a run handed a turn from now on is cut short
   * at once. A turn a send still prepares gets the short run lease, so if the
   * process ends before the send hands it over, the reaper finds it within
   * that lease. Resolves once nothing is owned any more but runs left
   * running, the turns' follow-ups included, saying whether every run stored
   * its outcome; the caller bounds the wait.
   */
  async relinquish(
    relinquishment: ChatTurnRelinquishment,
  ): Promise<ChatTurnRunEnd> {
    this.relinquishing = true;
    try {
      return await this.relinquishOwned(relinquishment);
    } finally {
      this.relinquishing = false;
    }
  }

  private async relinquishOwned(
    relinquishment: ChatTurnRelinquishment,
  ): Promise<ChatTurnRunEnd> {
    const ends = new Map<ChatTurnRun, Promise<ChatTurnRunEnd>>();
    const shortened = new Set<ChatTurnClaim>();
    /** Runs that missed their hand-over budget; their turns stay running. */
    const leftRunning = new Set<ChatTurnRun>();
    const owned = () =>
      [...this.liveRuns.values()].filter((run) => !leftRunning.has(run));
    while (owned().length > 0 || this.claims.size > 0) {
      const { promise: changed } = this.changed;
      for (const claim of this.claims) {
        if (!shortened.has(claim)) {
          shortened.add(claim);
          // loss-ok: the claim has a lease that also runs out by itself, only
          // later
          detached(
            async () => this.followUp(shortenClaimLease(claim)),
            "chat-turn-run.relinquish-claim",
          );
        }
      }
      const current: Promise<ChatTurnRunEnd>[] = [];
      for (const run of owned()) {
        const runEnd =
          ends.get(run) ??
          run.giveUp(relinquishment).then((end) => {
            if (end !== "left-running") {
              return end;
            }
            leftRunning.add(run);
            return "unstored" as const;
          });
        ends.set(run, runEnd);
        current.push(runEnd);
      }
      // A live run's end is still pending (a run leaves `liveRuns` before its
      // end resolves), so this waits for a run to end or for a change.
      await Promise.race([...current, changed]);
    }
    const settled = await Promise.all(ends.values());
    // A run's follow-ups start before it ends; a follow-up may start another.
    while (this.followUps.size > 0) {
      await Promise.all(this.followUps);
    }
    return settled.includes("unstored") ? "unstored" : "stored";
  }

  private noteChange(): void {
    this.changed.resolve(undefined);
    this.changed = Promise.withResolvers<undefined>();
  }
}

/** Give a claimed turn the short run lease; a failure leaves the long one. */
const shortenClaimLease = async (claim: ChatTurnClaim): Promise<void> => {
  const renewed = await renewChatTurnExecutionLease(claim);
  if (Result.isError(renewed)) {
    observeFailure(renewed.error, { sink: HEARTBEAT_FAILED_SINK });
  }
};

/** What this process owns of chat turns. */
export const processChatTurnOwnership = new ChatTurnOwnership();

export class ChatTurnRun {
  /** What cuts the run's producer short. */
  readonly control: ChatTurnRunControl;
  private readonly options: ChatTurnRunOptions;
  private readonly ownership: ChatTurnOwnership;
  private readonly settledResolvers = Promise.withResolvers<ChatTurnRunEnd>();
  private readonly handOverController = new AbortController();
  private state: ChatTurnRunState = { status: "ready" };
  private stored = false;
  private continuationProduction: "not-started" | "started" = "not-started";
  private upstream:
    | { status: "not-started" }
    | { status: "producing"; closed: Promise<undefined> }
    | { status: "closed" } = { status: "not-started" };
  /** A cut requested before the run produced; applied once it does. */
  private pendingAbort: string | undefined;
  /** Whether a look at the sender's access has no answer yet. */
  private accessLook: "answered" | "open" = "answered";
  /** What the first explained delivery failure said, if delivery failed. */
  private deliveryFailure: AIErrorKind = "unknown";
  private provider: ChatTurnObservation["provider"] = "none";

  constructor(options: ChatTurnRunOptions) {
    this.options = options;
    const deadlineSignal = this.deadlineSignalOf(options.bound);
    const abortController = abortControllerFromSignal(deadlineSignal);
    this.control = {
      abortController,
      providerAbortController:
        options.admission === undefined
          ? abortController
          : abortControllerFromSignal(
              AbortSignal.any([
                abortController.signal,
                options.admission.signal,
              ]),
            ),
      deadlineSignal,
      handOverSignal: this.handOverController.signal,
      ...(options.admission === undefined
        ? {}
        : { admissionSignal: options.admission.signal }),
    };
    this.ownership = options.ownership ?? processChatTurnOwnership;
    this.ownership.adopt(this);
  }

  get execution(): ChatTurnExecution {
    return this.options.owner.execution;
  }

  get threadId(): SafeId<"chatThread"> {
    return this.options.owner.threadId;
  }

  private deadlineSignalOf(bound: ChatTurnRunBound): AbortSignal {
    switch (bound.type) {
      case "provider-deadline":
        return (
          this.options.createDeadlineSignal?.(bound.deadlineMs) ??
          AbortSignal.timeout(bound.deadlineMs)
        );
      case "computer-liveness":
        // No clock of this process ends the run; see `ChatTurnRunBound`.
        return new AbortController().signal;
      default:
        bound satisfies never;
        return panic("Unhandled chat turn run bound");
    }
  }

  /** Name the provider the run's model resolved to, for its settlement count. */
  attributeProvider(provider: AIProvider): void {
    this.provider = provider;
  }

  private countSettlement(
    outcome: ChatTurnOutcome["type"],
    failureCode: ChatTurnFailureCode | null,
  ): void {
    countChatTurnSettlement(
      { mode: this.options.mode, provider: this.provider },
      outcome,
      failureCode,
    );
  }

  /** Resolves once the run is over, saying whether it stored an outcome. */
  get settled(): Promise<ChatTurnRunEnd> {
    return this.settledResolvers.promise;
  }

  /** A continuation cannot execute once its admission has been lost. */
  startContinuationProduction(): boolean {
    if (this.control.admissionSignal?.aborted) {
      return false;
    }
    this.continuationProduction = "started";
    return true;
  }

  /** Only an untouched continuation can return to its original user checkpoint. */
  get restorableCheckpoint(): PersistableChatMessage | undefined {
    if (
      this.continuationProduction !== "not-started" ||
      !this.control.admissionSignal?.aborted ||
      isCutByStopOrOwnerLoss(this.control.abortController.signal)
    ) {
      return undefined;
    }
    const checkpoint = this.options.continuation?.checkpoint;
    return checkpoint !== undefined && memberWaitsOf(checkpoint).length > 0
      ? checkpoint
      : undefined;
  }

  /** The approvals whose calls this run knows never started: its
   *  continuation's answers, while its production never began. */
  private get unstartedApprovals(): UnstartedApprovals {
    const { continuation } = this.options;
    return this.continuationProduction === "not-started" &&
      continuation !== undefined
      ? continuation.answers.unstarted()
      : NO_UNSTARTED_APPROVALS;
  }

  /** The event a continuation's stream opens production with, if any. */
  committedAnswersChunk(): PublicStreamChunk | null {
    return this.options.continuation?.answers.committedChunk() ?? null;
  }

  private async restoreCheckpoint(checkpoint: PersistableChatMessage) {
    const interaction = memberWaitsOf(checkpoint).at(0);
    const { continuation, owner } = this.options;
    if (interaction === undefined || continuation === undefined) {
      return panic("A restorable chat checkpoint must await user input");
    }
    return await ResumedAnswers.restoreAwaitingCheckpoint(
      continuation.answers,
      { checkpoint, interaction, owner },
    );
  }

  // Closing the owned output also closes the nested SDK iterator. Its async
  // finalizers (metering and MCP disposal) belong to the admission lifetime.
  private trackUpstream(
    output: AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> {
    const closed = Promise.withResolvers<undefined>();
    this.upstream = { status: "producing", closed: closed.promise };
    const ended = () => {
      this.upstream = { status: "closed" };
      closed.resolve(undefined);
    };
    return (async function* () {
      try {
        yield* output;
      } finally {
        ended();
      }
    })();
  }

  /**
   * Start producing `output`, built against `control`, and serve it. The
   * response is a viewer: closing it detaches delivery while the producer
   * keeps draining into the log under its existing deadlines and ownership.
   * `viewer` is the credential that asked for it, and the response ends with
   * that credential the same way.
   */
  produce(
    output: AsyncIterable<StreamChunk>,
    durability: StreamDurability,
    viewer: SseStreamBinding,
  ): Response {
    return eagerlyDeliverTurn(
      withSseHeartbeat(this.startProducing(output, durability), viewer),
      this.options.onDeliveryStalled,
    );
  }

  /**
   * Start producing `output` with nobody watching it: a turn this task took
   * over from one that stopped. The producer drains into the log exactly as
   * it does once a viewer of `produce` leaves, and pages join the log as they
   * join any turn they did not start.
   */
  async pump(
    output: AsyncIterable<StreamChunk>,
    durability: StreamDurability,
  ): Promise<void> {
    await this.startProducing(output, durability).body?.cancel();
  }

  private startProducing(
    output: AsyncIterable<StreamChunk>,
    durability: StreamDurability,
  ): Response {
    if (this.state.status !== "ready") {
      return panic(`A chat turn run cannot produce once ${this.state.status}`);
    }
    this.state = { status: "producing", heartbeat: this.startHeartbeat() };
    // Building the response starts its pump, which pulls the stream first.
    const response = toServerSentEventsResponse(
      this.options.admission === undefined
        ? output
        : this.trackUpstream(output),
      {
        // Run control cuts the provider; delivery drains its terminal events.
        durability: {
          adapter: reportDeliveryFailuresByKind(durability, (failure) => {
            // The run log reports its own refusals; any other failure
            // (the store's) reaches the stream only as its kind.
            if (!ChatRunLogRefusedError.is(failure.cause)) {
              observeFailure(failure.cause, {
                sink: DURABILITY_FAILED_SINK,
                ctx: { threadId: this.options.owner.threadId },
              });
            }
            if (this.deliveryFailure === "unknown") {
              this.deliveryFailure = failure.kind;
            }
          }),
        },
        headers: { [CHAT_RESPONSE_HEADER.turnId]: this.execution.id },
      },
    );
    if (this.pendingAbort !== undefined) {
      this.abort(this.pendingAbort);
    }
    return response;
  }

  /**
   * Store the run's outcome through `persist`, which reports what the turn row
   * now holds. A run settles once, and counts the outcome `persist` stored,
   * never the one it proposed, and nothing when another owner settled the turn.
   * A `persist` that cannot store fails the run itself before it throws, and
   * that failure, once stored, is what is counted.
   */
  async settle(
    persist: () => Promise<ChatTurnStoredSettlement>,
  ): Promise<void> {
    if (this.state.status !== "producing") {
      panic(`A chat turn run cannot settle once ${this.state.status}`);
    }
    // Settling ends the run's hold on the turn: from here a beat would find
    // the turn no longer running and cut the response's last chunks.
    this.state.heartbeat.stop();
    try {
      const checkpoint = this.restorableCheckpoint;
      if (checkpoint === undefined) {
        const settlement = await persist();
        switch (settlement.type) {
          case "stored": {
            this.stored = true;
            const { outcome } = settlement;
            this.countSettlement(
              outcome.type,
              outcome.type === "failed"
                ? AI_ERROR_FAILURE_CODE[outcome.error]
                : null,
            );
            break;
          }
          case "not-owned":
          case "chat-gone":
          case "handed-over":
            this.stored = true;
            break;
          case "failed-instead":
            // `fail` recorded whether the failure was stored.
            break;
          default:
            settlement satisfies never;
            panic("Unhandled chat turn settlement");
        }
      } else {
        const restored = await this.restoreCheckpoint(checkpoint);
        this.stored =
          Result.isOk(restored) || ChatTurnNotOwnedError.is(restored.error);
        if (
          Result.isError(restored) &&
          !ChatTurnNotOwnedError.is(restored.error)
        ) {
          observeFailure(restored.error, {
            sink: SETTLEMENT_FAILED_SINK,
            ctx: { threadId: this.options.owner.threadId },
          });
        }
      }
    } finally {
      this.release();
    }
  }

  /**
   * Store the answer so far of a turn this run released through `persist`
   * and tell adopters, once its reader stopped and its log is drained. A
   * release that cannot be stored fails the turn at once, so the member can
   * write on without waiting for its lease.
   */
  async settleHandOver(
    persist: () => Promise<Result<ReleasedTurnPersistence, unknown>>,
  ): Promise<void> {
    await this.settle(async () => {
      const released = (await Result.tryPromise(persist)).andThen(
        (stored) => stored,
      );
      if (Result.isError(released)) {
        observeFailure(released.error, {
          sink: HAND_OVER_FAILED_SINK,
          ctx: { threadId: this.options.owner.threadId },
        });
        await this.fail("persistence", true);
        return { type: "failed-instead" };
      }
      const stored = released.value;
      switch (stored.type) {
        case "handed-over":
          ringChatTurnAdopters(stored.turn);
          return { type: "handed-over" };
        case "ended":
          return stored.settlement;
        default:
          stored satisfies never;
          return panic("Unhandled chat turn release");
      }
    });
  }

  /**
   * Track `work`, which runs past the end of this turn (a title, say): its
   * owner waits for it before the process gives up its database. Returns
   * `work` for the caller to detach under its own label.
   */
  async followUp<T>(work: Promise<T>): Promise<T> {
    return await this.ownership.followUp(work);
  }

  /** A detached action acquires its own lease only after this one releases. */
  async followUpAfterSettlement<T>(work: () => Promise<T>): Promise<T> {
    return await this.ownership.followUp(
      this.options.admission === undefined ? work() : this.settled.then(work),
    );
  }

  /**
   * Store the turn as failed: the run cannot produce, or cannot store what it
   * produced. A run that never produced closes its connectors and is done.
   * Never throws: a failure it cannot store is reported, and the turn's lease
   * then ends it.
   */
  async fail(
    code: ChatTurnFailureCode,
    retryable: boolean,
    error: AIErrorKind = "unknown",
  ): Promise<void> {
    const { status } = this.state;
    if (status === "settled") {
      panic("A settled chat turn run cannot fail");
    }
    const { owner } = this.options;
    const checkpoint = this.restorableCheckpoint;
    const failure =
      checkpoint === undefined
        ? await persistFailedChatTurn({
            code,
            error,
            execution: owner.execution,
            flushSearchRepairs: owner.flushSearchRepairs,
            owningAssistantMessage: owner.owningAssistantMessage,
            recordAuditEvent: owner.recordAuditEvent,
            retryable,
            safeDb: owner.safeDb,
            threadId: owner.threadId,
            unstarted: this.unstartedApprovals,
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          })
        : await this.restoreCheckpoint(checkpoint);
    const settledElsewhere =
      Result.isError(failure) && ChatTurnNotOwnedError.is(failure.error);
    if (checkpoint === undefined && Result.isOk(failure)) {
      // Counted only once stored, so the count matches the turn row: a turn
      // another owner settled keeps (and counts) that outcome, and one whose
      // failure cannot be stored is left to its lease.
      this.countSettlement("failed", code);
    }
    if (Result.isOk(failure) || settledElsewhere) {
      // A turn another execution or the reaper settled first keeps that
      // outcome: the fence refused this run, and nothing is left to store.
      this.stored = true;
    } else {
      observeFailure(failure.error, {
        sink: SETTLEMENT_FAILED_SINK,
        ctx: { threadId: owner.threadId },
      });
    }
    if (status !== "ready") {
      return;
    }
    await this.closeConnectors();
    this.release();
  }

  /** The durable pump ended without a persistence event; no later iterator
   * callback can release this producing run. */
  async failProduction(source: "not-started" | "started"): Promise<void> {
    if (this.state.status !== "producing") {
      panic(`Cannot fail a producer once ${this.state.status}`);
    }
    try {
      // A delivery failure the stream explained settles the turn with the same
      // kind, so a reload shows what the live stream did.
      const kind = this.deliveryFailure;
      await (kind === "unknown"
        ? this.fail("internal", true)
        : this.fail(
            AI_ERROR_FAILURE_CODE[kind],
            AI_ERROR_RETRYABLE[kind],
            kind,
          ));
      if (source === "not-started") {
        // trackUpstream prepares a completion promise before the iterator is
        // pulled. An unused iterator has no finally to resolve that promise.
        this.upstream = { status: "closed" };
        await this.closeConnectors();
      }
    } finally {
      // A failed durable pump can leave an iterator.next() blocked on provider
      // output. End that source before waiting for its admission finalizers.
      if (source === "started") {
        this.abort(CHAT_TURN_PRODUCTION_FAILED_REASON);
      }
      this.release();
    }
  }

  private async closeConnectors(): Promise<void> {
    const { connectors } = this.options;
    if (connectors !== undefined) {
      const closed = await Result.tryPromise(
        async () => await connectors.close(),
      );
      if (Result.isError(closed)) {
        observeFailure(closed.error, {
          sink: CONNECTOR_CLOSE_FAILED_SINK,
          ctx: { threadId: this.options.owner.threadId },
        });
      }
    }
  }

  /** Stop the run as the user's cancel; resolves once it is over. */
  async stop(): Promise<ChatTurnRunEnd> {
    this.abortForStop();
    return await this.settled;
  }

  /**
   * End the run because its process is going away: it stores what it has as
   * `owner-lost` and resolves once that is stored.
   */
  async relinquish(): Promise<ChatTurnRunEnd> {
    this.abort(CHAT_TURN_OWNER_LOST_REASON);
    return await this.settled;
  }

  /**
   * Give the run up as `relinquishment` says. A run left running missed its
   * hand-over budget: its turn keeps today's lease and reaper.
   */
  async giveUp(
    relinquishment: ChatTurnRelinquishment,
  ): Promise<ChatTurnRunEnd | "left-running"> {
    switch (relinquishment.type) {
      case "end":
        return await this.relinquish();
      case "hand-over":
        return handsOverUnder(this.options.bound) &&
          this.state.status === "producing"
          ? await this.handOverWithin(relinquishment.budgetMs)
          : await this.relinquish();
      default:
        relinquishment satisfies never;
        return panic("Unhandled chat turn relinquishment");
    }
  }

  /**
   * Release the turn to another task: its reader stops after the event it
   * is on, records where, and the answer so far is stored for an adopter
   * (`settleHandOver`), while the computer goes on. The heartbeat stops
   * first: the release is the run's last word on the turn, under the lease it
   * holds. Resolves once the release is stored, or the turn settled
   * otherwise; `left-running` once `budgetMs` passed without either.
   */
  private async handOverWithin(
    budgetMs: number,
  ): Promise<ChatTurnRunEnd | "left-running"> {
    if (this.state.status === "producing") {
      this.state.heartbeat.stop();
    }
    this.handOverController.abort();
    const budget = Promise.withResolvers<"left-running">();
    const timer = setTimeout(() => {
      budget.resolve("left-running");
    }, budgetMs);
    try {
      return await Promise.race([this.settled, budget.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Upstream's explicit-cancel reason, not a `DOMException`: the run then
   * reads as the user's cancel, never as a closed connection.
   */
  private abortForStop(): void {
    this.abort(RUN_CANCEL_REASON);
  }

  /**
   * Cut the run short with `reason`. A run not yet producing keeps the reason
   * until it produces: the response's pump never reads a stream whose
   * controller is already aborted, so the run would never store its outcome.
   */
  private abort(reason: string): void {
    if (this.state.status === "ready") {
      this.pendingAbort ??= reason;
      return;
    }
    const { abortController } = this.control;
    if (!abortController.signal.aborted) {
      abortController.abort(reason);
    }
  }

  /**
   * Look at the sender's access, one look at a time: a look without an answer
   * keeps its connection, so later beats skip theirs. The beat waits only so
   * long; an answer that comes later still counts.
   */
  private async watchSenderAccess(isStopped: () => boolean): Promise<void> {
    if (this.accessLook === "open") {
      return;
    }
    const {
      accessTimeoutMs: timeoutMs = CHAT_TURN_RUN_HEARTBEAT.accessTimeoutMs,
    } = this.options.heartbeat ?? CHAT_TURN_RUN_HEARTBEAT;
    this.accessLook = "open";
    const look = async () => {
      try {
        await this.stopWithoutAccess(isStopped);
      } finally {
        this.accessLook = "answered";
      }
    };
    const waited = await Result.tryPromise(
      async () =>
        await withTimeout(look, {
          label: "chat turn sender access",
          timeoutMs,
        }),
    );
    if (Result.isError(waited) && !isStopped()) {
      observeFailure(waited.error, { sink: HEARTBEAT_FAILED_SINK });
    }
  }

  /**
   * End the turn as their own stop would once its sender lost what it started
   * with. Only an answer ends it: after a failed read a later beat asks again.
   */
  private async stopWithoutAccess(isStopped: () => boolean): Promise<void> {
    const { safeDb, sender, userId, workspaceId } = this.options.owner;
    const access = await readChatSenderAccess({
      safeDb,
      sender,
      userId,
      workspaceId,
    });
    if (isStopped()) {
      return;
    }
    if (Result.isError(access)) {
      observeFailure(access.error, { sink: HEARTBEAT_FAILED_SINK });
      return;
    }
    if (access.value === "ended") {
      this.abortForStop();
    }
  }

  /**
   * Look at the turn row on an interval until the run is cut short, renewing
   * the lease every few beats, and at its sender's access. A run that finds
   * its turn no longer its own stops producing: another owner, or the reaper,
   * settles it.
   */
  private startHeartbeat(): ChatTurnRunHeartbeatHandle {
    const { heartbeat = CHAT_TURN_RUN_HEARTBEAT, owner } = this.options;
    let beats = 0;
    let stopped = false;
    const beat = async () => {
      beats += 1;
      const lookup = {
        execution: owner.execution,
        safeDb: owner.safeDb,
      };
      const standing =
        beats % heartbeat.renewEvery === 0
          ? await renewChatTurnExecutionLease(lookup)
          : await readChatTurnExecutionStanding(lookup);
      // A beat that lands after the heartbeat stopped reports a turn the run
      // is settling or has settled itself.
      if (stopped) {
        return;
      }
      // A failed read or renewal is transient: the lease still holds, and the
      // next beat asks again.
      if (Result.isError(standing)) {
        observeFailure(standing.error, { sink: HEARTBEAT_FAILED_SINK });
        return;
      }
      switch (standing.value) {
        case "owned":
          await this.watchSenderAccess(() => stopped);
          return;
        case "stop-requested":
          this.abortForStop();
          return;
        case "lost":
          this.abort(CHAT_TURN_OWNER_LOST_REASON);
          return;
        default:
          standing.value satisfies never;
          panic(`Unhandled standing: ${String(standing.value)}`);
      }
    };
    /** The beat still reading the turn, settled either way. */
    let beating: Promise<unknown> | undefined;
    const interval = setInterval(() => {
      if (beating !== undefined) {
        return;
      }
      const current = beat();
      // loss-ok: the next beat renews the lease; a process that ends keeps no
      // turn to renew
      detached(async () => current, "chat-turn-run.heartbeat");
      beating = Promise.allSettled([current]).finally(() => {
        beating = undefined;
      });
    }, heartbeat.intervalMs);
    interval.unref();
    const stop = () => {
      stopped = true;
      clearInterval(interval);
    };
    this.control.abortController.signal.addEventListener("abort", stop, {
      once: true,
    });
    return {
      idle: async () => {
        await beating;
      },
      stop,
    };
  }

  /**
   * End the run: it is no longer owned, and it is over (`settled` resolves)
   * once a beat still reading its turn is done, so nothing of it touches the
   * database after that. Its response does not wait for the beat.
   */
  private release(): void {
    const { state } = this;
    this.state = { status: "settled" };
    const end: ChatTurnRunEnd = this.stored ? "stored" : "unstored";
    if (state.status !== "producing") {
      this.ownership.release(this);
      this.finishSettlement(end);
      return;
    }
    state.heartbeat.stop();
    // Handed to the owner before the run leaves it, so giving up the
    // process's turns at any moment from here still waits for that beat.
    const idle = this.ownership.followUp(state.heartbeat.idle());
    this.ownership.release(this);
    this.finishSettlement(idle.then(() => end));
  }
  private finishSettlement(
    end: ChatTurnRunEnd | Promise<ChatTurnRunEnd>,
  ): void {
    const { admission } = this.options;
    if (admission === undefined) {
      this.settledResolvers.resolve(end);
      return;
    }
    const upstreamClosed =
      this.upstream.status === "producing"
        ? this.upstream.closed
        : Promise.resolve(undefined);
    // Persistence runs within the output iterator: it must return so the
    // iterator can close. Only the end receipt waits for both settlements.
    const completed = this.ownership.followUp(
      Promise.resolve(end).then(async (settled) => {
        // A stuck SDK finalizer must not renew capacity indefinitely after
        // fenced persistence.
        const timeoutMs = sourceCloseTimeoutMs(this.options.bound);
        const closed = await Result.tryPromise(
          async () =>
            await (this.options.waitForUpstream ?? withTimeout)(
              async () => await upstreamClosed,
              { label: "chat-upstream-finalization", timeoutMs },
            ),
        );
        if (Result.isError(closed)) {
          logger.warn("chat.turn.upstream_finalization_timeout", {
            executionId: this.execution.executionId,
            timeoutMs,
          });
        }
        await admission.release();
        return settled;
      }),
    );
    this.settledResolvers.resolve(completed);
  }
}

/**
 * Stop the run `executionId` names if this process owns it. Resolves once the
 * run is over; null when another process owns the run.
 */
export const stopLocalChatTurnRun = (
  executionId: string,
): Promise<ChatTurnRunEnd> | null =>
  processChatTurnOwnership.run(executionId)?.stop() ?? null;

/** Give up every chat turn this process owns; see `relinquish`. */
export const relinquishChatTurnRuns = async (
  relinquishment: ChatTurnRelinquishment,
): Promise<ChatTurnRunEnd> =>
  await processChatTurnOwnership.relinquish(relinquishment);
