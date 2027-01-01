import { panic, Result } from "better-result";

import {
  type HarnessInteractionResponse,
  type HarnessLiveSession,
  HarnessRespondError,
  HarnessSteerError,
  type HarnessSteerInput,
  type HarnessTurn,
} from "./adapter";
import { type Clock, startAwakeTimer, wallClock } from "./awake-timer";
import { createEventQueue } from "./event-queue";
import {
  type HarnessEvent,
  type HarnessSessionLoss,
  sessionHoldsHistory,
} from "./events";
import {
  FALLBACK_FAILURE,
  isFallbackNotice,
  rejectsSession,
} from "./session-recovery";

/** Fire-and-forget work whose rejection goes to the caller's error sink. */
export type Detached = (
  operation: unknown,
  context: `${string}.${string}`,
) => void;

/** How a harness process ended. */
export type HarnessExit = { exitCode: number | null; signal: string | null };

/** What a turn needs of the harness process that hosts it to stop it. */
type HarnessTurnProcess = {
  /** Settles when the process has exited, however that happened. */
  readonly exited: Promise<HarnessExit>;
  closeInput: () => void;
  kill: () => Promise<HarnessExit>;
};

/**
 * What a harness process runs in the background, for a turn's end. `keep` is
 * asked once the turn completed: the process as a live session when work its
 * agent started still runs, `null` to end it. `stopBackground` ends that work
 * through the harness's own protocol before the process is closed.
 */
export type HarnessTurnBackground<TClient> = {
  keep: (client: TClient) => Promise<HarnessLiveSession | null>;
  stopBackground: (client: TClient) => Promise<void>;
};

/**
 * End the harness's background tasks within `ms`. A stop that fails or
 * outlasts it lets the rest of the ending go on: the process closes and its
 * tree ends either way.
 */
export const stopBackgroundWithin = async (
  stop: () => Promise<void>,
  ms: number,
) => {
  await settlesWithin(Result.tryPromise(stop), ms);
};

/** Whether `promise` settles within `ms`. */
export const settlesWithin = async (promise: Promise<unknown>, ms: number) =>
  Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);

export const respondError = (
  reason: HarnessRespondError["reason"],
  message: string,
) => Result.err(new HarnessRespondError({ reason, message }));

/**
 * How long a turn waits after the harness says it is retrying the provider,
 * with nothing else happening, before it ends as stalled. Long, so a slow
 * provider that recovers is never cut off.
 */
const RETRY_STALL_MS = 10 * 60_000;

/**
 * How long a turn waits on the model with nothing at all from the harness
 * before it ends as unanswered: no tool runs and no question waits on the
 * member, so the harness is waiting on a model request that never answers
 * (a dropped connection, a gateway holding the request open). Output streams
 * within seconds, so this is long enough for any slow answer.
 */
const SILENCE_MS = 10 * 60_000;

/**
 * How long the same wait lasts before the turn says that the harness is
 * silent. Only said: the turn goes on, and `SILENCE_MS` counts on through it.
 */
const SILENT_NOTICE_MS = 2 * 60_000;

const isTerminal = (event: HarnessEvent) =>
  event.type === "turn.completed" ||
  event.type === "turn.interrupted" ||
  event.type === "turn.failed";

/**
 * The part of a harness turn that does not depend on the harness's protocol:
 * the event stream, the single terminal event that closes it, and the stop
 * sequence. The terminal event also ends the process: the harness's
 * background tasks first, then a clean exit (its session is saved), killed
 * after the grace period. A completed turn whose agent left work running in
 * the background keeps the process instead, when the adapter says so, for
 * the chat's next turn (`HarnessLiveSession`).
 */
export class HarnessTurnLifecycle<TClient extends HarnessTurnProcess> {
  private readonly queue = createEventQueue<HarnessEvent>();
  private readonly terminal = Promise.withResolvers<undefined>();
  private hasEnded = false;
  private isInterrupting = false;
  private attached: TClient | null = null;
  /** Every input the turn was steered with. */
  private readonly inputs = new Set<string>();
  /** Inputs whose `input.settled` is not out yet. */
  private readonly unsettled = new Set<string>();
  /** Armed by a retry; any other event before it fires is progress. */
  private cancelRetryStall: (() => void) | null = null;
  /**
   * Armed while the turn waits on the model; anything heard rearms it. One
   * wait with two ends: the notice, then the turn's failure.
   */
  private cancelSilence: (() => void) | null = null;
  /** The silence was said (`silent`) and its end was not yet. */
  private saidSilent = false;
  /** Tool calls started and not completed: the turn waits on them. */
  private readonly runningTools = new Set<string>();
  /** Approvals and questions waiting on the member. */
  private readonly waitingOnMember = new Set<string>();
  /** The message whose text streams now, and what was written of it so far. */
  private message: { id: string; text: string } | null = null;
  /** The messages that ended: a message ends once, with the words it showed. */
  private readonly endedMessages = new Set<string>();
  private holdsHistory = false;
  private lost: HarnessSessionLoss | null = null;
  private soleNotice = false;
  private readonly onSessionLost: (() => void) | undefined;
  /** How the terminal event left the process: kept, or ended (`null`). */
  private settled: Promise<HarnessLiveSession | null> | null = null;
  /** A kept process was handed to `release`'s caller. */
  private handedOver = false;

  readonly gracePeriodMs: number;
  private readonly retryStallMs: number;
  private readonly silenceMs: number;
  private readonly silentNoticeMs: number;
  private readonly clock: Clock;
  private readonly detached: Detached;
  private readonly shutdownContext: `${string}.shutdown`;
  private readonly background: HarnessTurnBackground<TClient> | null;

  constructor(options: {
    gracePeriodMs: number;
    detached: Detached;
    /** Names the turn's shutdown in a detached failure, e.g. `codex-turn`. */
    name: string;
    /** See `RETRY_STALL_MS`. */
    retryStallMs?: number;
    /** See `SILENCE_MS`. */
    silenceMs?: number;
    /** See `SILENT_NOTICE_MS`. */
    silentNoticeMs?: number;
    /** The wall clock when unset. */
    clock?: Clock;
    /** What the harness runs in the background; nothing when unset. */
    background?: HarnessTurnBackground<TClient>;
    onSessionLost?: () => void;
  }) {
    this.gracePeriodMs = options.gracePeriodMs;
    this.retryStallMs = options.retryStallMs ?? RETRY_STALL_MS;
    this.silenceMs = options.silenceMs ?? SILENCE_MS;
    this.silentNoticeMs = options.silentNoticeMs ?? SILENT_NOTICE_MS;
    this.clock = options.clock ?? wallClock;
    this.detached = options.detached;
    this.shutdownContext = `${options.name}.shutdown`;
    this.background = options.background ?? null;
    this.onSessionLost = options.onSessionLost;
  }

  /** The harness process, once it is attached. */
  get client(): TClient | null {
    return this.attached;
  }

  /** The terminal event was emitted, or the turn never started. */
  get ended(): boolean {
    return this.hasEnded;
  }

  /** The user stopped the turn; whatever the harness reports next ends it. */
  get interrupting(): boolean {
    return this.isInterrupting;
  }

  /** The message whose text streamed in part and has not ended, by id. */
  get openMessage(): string | null {
    return this.message?.id ?? null;
  }

  /** Whether the message ended; nothing more is written of it. */
  hasEndedMessage(messageId: string): boolean {
    return this.endedMessages.has(messageId);
  }

  attach(client: TClient) {
    this.attached = client;
  }

  /** The turn never started; nothing more is emitted. */
  abandon() {
    this.hasEnded = true;
    this.quiet();
    this.queue.close();
  }

  turn(session: {
    respond: (
      response: HarnessInteractionResponse,
    ) => Result<void, HarnessRespondError>;
    /**
     * Hand the running turn the message. Called once per input, before the
     * terminal event; the session settles it through `settleInput`, and the
     * terminal event settles it `rejected` if the session has not.
     */
    steer: (input: HarnessSteerInput) => void;
    interrupt: () => Promise<void>;
  }): HarnessTurn {
    return {
      events: this.queue.items,
      respond: async (response) =>
        await Promise.resolve(session.respond(response)),
      steer: async (input) =>
        await Promise.resolve(this.steer(input, session.steer)),
      interrupt: async () => session.interrupt(),
      release: async () => this.release(),
      dispose: async () => this.dispose(),
      sessionLost: () => this.lost,
    };
  }

  private steer(
    input: HarnessSteerInput,
    hand: (input: HarnessSteerInput) => void,
  ): Result<void, HarnessSteerError> {
    if (this.hasEnded) {
      return Result.err(
        new HarnessSteerError({
          reason: "turn_ended",
          message: "The turn has already ended.",
        }),
      );
    }
    // An input handed over again (a desktop that restarted before it
    // recorded the first) keeps the one outcome it has or will have.
    if (this.inputs.has(input.inputId)) {
      return Result.ok();
    }
    this.inputs.add(input.inputId);
    this.unsettled.add(input.inputId);
    // A stop is on its way: whatever the harness does next ends the turn.
    if (this.isInterrupting) {
      this.settleInput(input.inputId, "rejected");
      return Result.ok();
    }
    hand(input);
    return Result.ok();
  }

  /**
   * Report what became of a steering message, once; a later report for the
   * same input, or one for an input never handed over, is dropped.
   */
  settleInput(inputId: string, status: "accepted" | "rejected") {
    if (this.hasEnded || !this.unsettled.delete(inputId)) {
      return;
    }
    this.queue.push({ type: "input.settled", inputId, status });
  }

  /**
   * Hand back every input the harness has not read: the turn of its own that
   * would have read them is over.
   */
  rejectInputs() {
    for (const inputId of [...this.unsettled]) {
      this.settleInput(inputId, "rejected");
    }
  }

  loseSession() {
    if (this.lost === null && !this.hasEnded) {
      this.lost = "session_not_saved";
      this.onSessionLost?.();
    }
  }

  /** Some CLIs return the reply only in the terminal result. */
  complete(
    event: Extract<HarnessEvent, { type: "turn.completed" }>,
    result?: string,
  ) {
    if (result !== undefined && result !== "" && this.message === null) {
      this.soleNotice =
        (this.endedMessages.size === 0 || this.soleNotice) &&
        isFallbackNotice(result);
    }
    this.emit(event);
  }

  emit(event: HarnessEvent) {
    if (this.hasEnded) {
      return;
    }
    if (event.type === "text.delta" || event.type === "text.completed") {
      if (this.endedMessages.has(event.messageId)) {
        return;
      }
      // A message without a word is none: it neither opens nor ends another.
      if ((event.type === "text.delta" ? event.delta : event.text) === "") {
        if (
          event.type === "text.completed" &&
          this.message?.id === event.messageId
        ) {
          this.endMessage();
        }
        return;
      }
    }
    if (event.type === "session.started") {
      this.holdsHistory = sessionHoldsHistory(event.continuation);
    }
    if (
      event.type === "turn.failed" &&
      this.holdsHistory &&
      rejectsSession(event.failure)
    ) {
      this.loseSession();
    }
    if (event.type === "turn.completed" && !this.isInterrupting) {
      const fallback =
        this.message === null
          ? this.soleNotice
          : this.endedMessages.size === 0 &&
            isFallbackNotice(this.message.text);
      if (fallback) {
        this.loseSession();
        this.emit({ type: "turn.failed", failure: FALLBACK_FAILURE });
        return;
      }
    }
    if (isTerminal(event)) {
      this.rejectInputs();
    }
    this.watchMessage(event);
    this.watchRetries(event);
    this.watchSilence(event);
    this.queue.push(event);
    if (isTerminal(event)) {
      this.hasEnded = true;
      this.quiet();
      this.queue.close();
      this.terminal.resolve(undefined);
      const settled = this.settle(event);
      this.settled = settled;
      this.detached(settled, this.shutdownContext);
    }
  }

  /**
   * End the message being written with the words written so far: the harness
   * writes no more of it, and may never say so itself.
   */
  endMessage() {
    if (this.message === null) {
      return;
    }
    const { id, text } = this.message;
    this.message = null;
    this.emit({ type: "text.completed", messageId: id, text });
  }

  /**
   * A harness writes one message at a time: the next one, in part or whole,
   * ends the last.
   */
  private watchMessage(event: HarnessEvent) {
    if (event.type !== "text.delta" && event.type !== "text.completed") {
      return;
    }
    const { messageId: id } = event;
    if (this.message?.id !== id) {
      this.endMessage();
    }
    if (event.type === "text.delta") {
      this.message = { id, text: (this.message?.text ?? "") + event.delta };
      return;
    }
    this.soleNotice =
      this.endedMessages.size === 0 &&
      isFallbackNotice(event.text) &&
      (this.message === null || event.text.startsWith(this.message.text));
    this.message = null;
    this.endedMessages.add(id);
  }

  /**
   * Keep the process when the turn completed with work still running in the
   * background and the adapter keeps it; end it otherwise.
   */
  private async settle(
    event: HarnessEvent,
  ): Promise<HarnessLiveSession | null> {
    const client = this.attached;
    if (client === null) {
      return null;
    }
    const background = this.background;
    if (
      background !== null &&
      event.type === "turn.completed" &&
      !this.isInterrupting
    ) {
      // A keep that fails leaves nothing kept: the process ends as usual.
      const kept = await Result.tryPromise(async () => background.keep(client));
      if (Result.isOk(kept) && kept.value !== null) {
        return kept.value;
      }
    }
    await this.shutdown();
    return null;
  }

  /**
   * A retry with nothing after it for `retryStallMs` ends the turn as
   * stalled; anything else the harness does in between is progress.
   */
  private watchRetries(event: HarnessEvent) {
    if (event.type === "notice" && event.notice.kind !== "retrying") {
      // A config warning or a missing capability says nothing about the
      // retry: neither progress nor a new attempt.
      return;
    }
    if (event.type === "notice") {
      this.cancelRetryStall ??= startAwakeTimer({
        clock: this.clock,
        durationMs: this.retryStallMs,
        onElapsed: () => {
          this.cancelRetryStall = null;
          this.emit({
            type: "turn.failed",
            failure: {
              type: "retry_stalled",
              message:
                "The harness kept retrying the provider without progress.",
            },
          });
        },
      });
      return;
    }
    this.clearRetryStall();
  }

  private clearRetryStall() {
    this.cancelRetryStall?.();
    this.cancelRetryStall = null;
  }

  /**
   * The harness wrote something that shows it is alive: output, progress,
   * bookkeeping of the request. Transport keepalives are not.
   */
  heard() {
    this.sayHeardAgain();
    this.rearmSilence();
  }

  /**
   * Which calls run and which interactions wait, so silence counts only while
   * the turn waits on the model. A retry hands the wait to `watchRetries`.
   */
  private watchSilence(event: HarnessEvent) {
    this.sayHeardAgain();
    switch (event.type) {
      case "tool.started":
        this.runningTools.add(event.toolCall.id);
        break;
      case "tool.completed":
        this.runningTools.delete(event.toolCall.id);
        break;
      case "approval.requested":
      case "question.requested":
        this.waitingOnMember.add(event.request.requestId);
        break;
      case "interaction.resolved":
        this.waitingOnMember.delete(event.requestId);
        break;
      case "notice":
        if (event.notice.kind === "retrying") {
          this.clearSilence();
          return;
        }
        break;
      // Output and bookkeeping: progress, nothing more.
      case "session.started":
      case "text.delta":
      case "text.completed":
      case "reasoning.completed":
      case "input.settled":
      case "model.rerouted":
      case "turn.completed":
      case "turn.interrupted":
      case "turn.failed":
        break;
      default:
        event satisfies never;
        panic("Unhandled harness event");
    }
    this.rearmSilence();
  }

  private rearmSilence() {
    this.clearSilence();
    if (
      this.hasEnded ||
      this.isInterrupting ||
      this.runningTools.size > 0 ||
      this.waitingOnMember.size > 0
    ) {
      return;
    }
    // The chat already says that a retry is on, also while the harness writes
    // something else meanwhile. Progress ended the retry before this runs.
    const cancelNotice =
      this.cancelRetryStall === null
        ? startAwakeTimer({
            clock: this.clock,
            durationMs: this.silentNoticeMs,
            onElapsed: () => {
              this.saidSilent = true;
              this.saySilence("silent");
            },
          })
        : null;
    const cancelFailure = startAwakeTimer({
      clock: this.clock,
      durationMs: this.silenceMs,
      onElapsed: () => {
        this.emit({
          type: "turn.failed",
          failure: {
            type: "request_unanswered",
            message:
              "The model provider did not answer for too long. The connection or a proxy in front of it may be down.",
          },
        });
      },
    });
    this.cancelSilence = () => {
      cancelNotice?.();
      cancelFailure();
    };
  }

  private clearSilence() {
    this.cancelSilence?.();
    this.cancelSilence = null;
  }

  private sayHeardAgain() {
    if (!this.saidSilent) {
      return;
    }
    this.saidSilent = false;
    this.saySilence("over");
  }

  /**
   * Straight to the queue, past `emit`: the turn says this itself, so it is
   * no sign of life and starts no wait over.
   */
  private saySilence(status: "silent" | "over") {
    if (!this.hasEnded) {
      this.queue.push({ type: "notice", notice: { kind: "silent", status } });
    }
  }

  /** No timer of the turn's outlives it. */
  private quiet() {
    this.clearSilence();
    this.clearRetryStall();
  }

  violation(message: string) {
    this.emit({
      type: "turn.failed",
      failure: { type: "protocol_violation", message },
    });
  }

  exited({ exitCode, signal }: HarnessExit) {
    if (this.isInterrupting) {
      this.emit({ type: "turn.interrupted" });
      return;
    }
    this.emit({
      type: "turn.failed",
      failure: {
        type: "harness_exited",
        message: "The harness stopped before the turn finished.",
        exitCode,
        signal,
      },
    });
  }

  /**
   * Ask the harness to stop the turn through `request`, which reports whether
   * the harness accepted the request. A refused or unconfirmed interrupt ends
   * the turn here; the shutdown that follows the terminal event kills the
   * harness.
   */
  async interrupt(request: (client: TClient) => Promise<boolean>) {
    const client = this.attached;
    if (this.hasEnded || this.isInterrupting || client === null) {
      return;
    }
    this.isInterrupting = true;
    this.clearSilence();
    this.sayHeardAgain();
    if (
      !(await request(client)) ||
      !(await settlesWithin(this.terminal.promise, this.gracePeriodMs))
    ) {
      this.emit({ type: "turn.interrupted" });
    }
  }

  /** How the turn left the process; a turn still going is interrupted. */
  private async settledProcess() {
    if (!this.hasEnded) {
      this.isInterrupting = true;
      this.emit({ type: "turn.interrupted" });
    }
    return (await this.settled) ?? null;
  }

  private async release() {
    const kept = await this.settledProcess();
    if (kept === null || this.handedOver) {
      return null;
    }
    this.handedOver = true;
    return kept;
  }

  private async dispose() {
    const kept = await this.settledProcess();
    if (kept !== null && !this.handedOver) {
      this.handedOver = true;
      await kept.end();
    }
  }

  /**
   * End the harness's background tasks, then ask the process to exit cleanly
   * so its session is saved, then kill it.
   */
  private async shutdown() {
    const client = this.attached;
    if (client === null) {
      return;
    }
    const background = this.background;
    if (background !== null) {
      await stopBackgroundWithin(
        async () => background.stopBackground(client),
        this.gracePeriodMs,
      );
    }
    client.closeInput();
    if (!(await settlesWithin(client.exited, this.gracePeriodMs))) {
      await client.kill();
    }
  }
}
