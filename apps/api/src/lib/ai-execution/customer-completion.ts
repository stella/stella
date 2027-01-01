import type { ModelMessage } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import type { AgentHarness } from "@stll/api-contract/agent-harness";
import type {
  AIRanOn,
  AIRanOnAcrossCalls,
} from "@stll/api-contract/ai-execution";
import {
  CHAT_LOCAL_RUN_LIMIT_METADATA_KEY,
  chatLocalRunLimitSchema,
} from "@stll/api-contract/chat-run-target";
import { pushEach } from "@stll/collections";
import { TimeoutError, withTimeout } from "@stll/concurrency/with-timeout";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  actionComputerSide,
  type ActionPlaceDeps,
  type CallCloudOptions,
  type CloudSide,
  cloudSideOfCall,
  type ComputerGap,
  type ComputerSide,
  decideActionPlace,
  type KeptComputer,
  type MemberComputer,
  openCompletionCeiling,
  type PlaceWithoutComputer,
  placeWithoutComputer,
  recordedReason,
  settleCloudSide,
  type SettledCloudSide,
  standingGap,
} from "@/api/lib/ai-execution/action-place";
import { actionPlaceDeps } from "@/api/lib/ai-execution/action-place-deps";
import {
  generateArtefact,
  readUnsourcedArtefact,
} from "@/api/lib/ai-generation/provenance";
import type { DesktopGeneration } from "@/api/lib/analytics/tanstack-ai";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import type { DesktopRunnerRunBell } from "@/api/lib/desktop-runner/doorbell";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import {
  DESKTOP_RUNNER_OPEN_RUN_STATES,
  type DesktopRunnerLostReason,
} from "@/api/lib/desktop-runner/states";
import type { RunOwner } from "@/api/lib/desktop-runner/store";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { ModelDeadlineExceededError } from "@/api/lib/errors/provider-call-error";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/load/request-time-limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { AIExecutionRecord } from "@/api/lib/rate-limit/action-desktop-paths";
import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";
import {
  generateTanStackObjectForTask,
  type generateTanStackTextForTask,
  withGenerationDeadline,
} from "@/api/lib/tanstack-ai-generate";
import { toTanStackValibotSchema } from "@/api/lib/tanstack-ai-schema";
import { desktopUsageFromMessage } from "@/api/lib/usage/desktop-usage";

/**
 * The owner of a customer AI action's completion: it runs the action on the
 * acting member's connected computer, through the coding-agent subscription
 * signed in there, whenever the action's kind runs as a completion
 * (`ACTION_DESKTOP_PATHS`), the organization prefers it and a ready harness
 * takes completions; otherwise, and whenever the computer cannot answer in
 * time or validly, in the cloud. Nothing a cloud model can answer waits for a
 * computer: every fallback is immediate and recorded with its reason.
 *
 * Without a usable cloud model there is nothing to fall back to: the computer
 * has the caller's whole deadline, and an action it does not answer ends with
 * an `ActionUnavailableError` that says why and what to do next.
 */

/** How long a completion's answer is awaited once started, accepted or not. */
const COMPLETION_ANSWER_MS = 90_000;

/**
 * The most an answer takes that one HTTP request waits for: the load balancer
 * ends a request after 60 s without a byte, and a refusal's own reason still
 * gets out. It also bounds a computer with no cloud model behind it for a
 * caller that set no deadline.
 */
export const REQUEST_ANSWER_MS = REQUEST_WORK_LIMIT_MS;

const MIN_DESKTOP_REMAINING_MS = 2000;
const CANCEL_BUDGET_MS = 250;
/** The most a caller waits for its cancelled run to end on the computer. */
const STOP_BUDGET_MS = 1000;
const DESKTOP_DEADLINE_LABEL = "Desktop completion";
const STOP_LABEL = "Stop desktop completion";

/** Between reads of a run when no ring arrives (a missed ring, another task). */
const COMPLETION_POLL_MS = 1000;

/** Messages of a completion's events read per page. */
const EVENT_PAGE = 500;

/** A message's content as a completion carries it: text only. */
const isTextOnly = (message: ModelMessage) =>
  typeof message.content === "string" ||
  (Array.isArray(message.content) &&
    message.content.every((part) => part.type === "text"));

/**
 * What one desktop completion came to: its final message's text, or why the
 * computer gave none.
 */
type DesktopAnswer =
  | {
      type: "answer";
      text: string;
      latencyMs: number;
      runId: string;
      usage: DesktopGeneration["usage"];
    }
  | { type: "gap"; gap: ComputerGap };

const gapAnswer = (gap: ComputerGap) => ({ type: "gap", gap }) as const;

/** A cancel of a completion run that did not reach its computer. */
const CANCEL_FAILED_SINK = failureSink({
  event: "ai_execution.completion_cancel_failed",
  expected: [],
});

/** Thrown when the action's admission was cancelled while it ran. */
export class CompletionCancelledError extends Error {
  constructor() {
    super("The AI action was cancelled");
    this.name = "CompletionCancelledError";
  }
}

const TEXT_MESSAGE_CONTENT = "TEXT_MESSAGE_CONTENT";

const textChunkSchema = v.looseObject({
  type: v.literal("run.event"),
  chunk: v.looseObject({
    type: v.literal(TEXT_MESSAGE_CONTENT),
    messageId: v.string(),
    delta: v.string(),
  }),
});

/** The text of the run's last message that has any, from its stored events. */
const finalText = (messages: readonly unknown[]) => {
  const texts = new Map<string, string>();
  let last: string | null = null;
  for (const message of messages) {
    const parsed = v.safeParse(textChunkSchema, message);
    if (!parsed.success) {
      continue;
    }
    const { messageId, delta } = parsed.output.chunk;
    texts.set(messageId, `${texts.get(messageId) ?? ""}${delta}`);
    last = messageId;
  }
  return last === null ? "" : (texts.get(last) ?? "");
};

/**
 * The owner's collaborators on the member's computer side. The cloud
 * generation is the caller's own: each action passes the one it would call
 * without the owner (`CustomerTextDeps`, `CustomerObjectDeps`), so the call
 * stays where the action's provenance is counted.
 */
export type CustomerCompletionDeps = Pick<
  ActionPlaceDeps,
  "readAccess" | "readCloud" | "readSeat"
> & {
  control: Pick<
    DesktopRunnerControl,
    | "readMemberRunners"
    | "countOpenCompletionRuns"
    | "startCompletionRun"
    | "readRun"
    | "readEvents"
    | "cancelRun"
  >;
  runBell: DesktopRunnerRunBell;
  now: () => number;
  answerMs: number;
  pollMs: number;
  /**
   * The request these calls belong to, when it asks the model more than once:
   * its first call picks the place and later calls keep it.
   */
  session?: CompletionSession | undefined;
  /**
   * Read right before each run starts: why the computer may no longer be
   * asked, or null. An error refuses a member nothing may run for any more.
   */
  beforeRun?:
    | (() => Promise<Result<ComputerGap | null, ActionUnavailableError>>)
    | undefined;
  /**
   * Told of each run a computer was given, before its answer is awaited. A gap
   * stops the run and ends the computer's part; its answer is dropped.
   */
  runTaken?: ((runId: string) => Promise<ComputerGap | null>) | undefined;
  /**
   * Read before a cloud model answers what the chosen computer did not: an
   * error is the refusal of a call that may not go there.
   */
  beforeFallback?:
    | ((gap: ComputerGap) => Promise<Result<void, ActionUnavailableError>>)
    | undefined;
};

export type CustomerTextDeps = CustomerCompletionDeps & {
  generateText: typeof generateTanStackTextForTask;
};

export type CustomerObjectDeps = CustomerCompletionDeps & {
  generateObject: typeof generateTanStackObjectForTask;
};

/** The owner's collaborators in the running service. */
export const customerCompletionDeps = (
  safeDb: SafeDb,
): CustomerCompletionDeps => {
  const { control, runBell } = getDesktopRunnerControl();
  return {
    ...actionPlaceDeps(safeDb),
    control,
    runBell,
    now: () => performance.now(),
    answerMs: COMPLETION_ANSWER_MS,
    pollMs: COMPLETION_POLL_MS,
  };
};

/**
 * The same for a structured answer that cites no decision and is returned,
 * never stored, with the cloud generation it falls back to.
 */
export const customerObjectDeps = (safeDb: SafeDb): CustomerObjectDeps => ({
  ...customerCompletionDeps(safeDb),
  generateObject: async (options) => {
    const generated = await generateArtefact({
      generator: "apps/api/src/lib/ai-execution/customer-completion.ts",
      sources: { decisionIds: [], inputs: [] },
      generate: async () => await generateTanStackObjectForTask(options),
    });
    if (Result.isError(generated)) {
      return panic("An answer that cites no decision has no source limit");
    }
    return readUnsourcedArtefact(generated.value);
  },
});

/** Where a run was when last read; null before it was started. */
type RunProgress = { state: RunView["state"] | null };

type RunAnswerOptions = {
  deps: CustomerCompletionDeps;
  progress: RunProgress;
  owner: RunOwner;
  actionKind: ActionKind;
  computer: MemberComputer;
  instructions: string;
  messages: readonly ModelMessage[];
  outputSchema: Readonly<Record<string, unknown>> | null;
  signal: AbortSignal;
  desktopDeadline: number;
  /** How long a run stopped early has to end. */
  stopMs: number;
};

type RunView = NonNullable<
  Awaited<
    ReturnType<CustomerCompletionDeps["control"]["readRun"]>
  > extends Result<infer TRun, unknown>
    ? TRun
    : never
>;

const isOpenRun = ({ state }: RunView) =>
  DESKTOP_RUNNER_OPEN_RUN_STATES.some((open) => open === state);

/**
 * What the reason a lost run ended with says about the computer. A member who
 * turned their agents off reads that rather than that the computer stopped
 * answering; an unlinked computer reports `lost` so the copy stays true when
 * another computer is still connected.
 */
const LOST_RUN_GAP = {
  not_reached: { type: "not_reached" },
  computer_relinked: { type: "lost" },
  turned_off_by_member: { type: "stopped_by_member" },
  access_removed: { type: "lost" },
  computer_unlinked: { type: "lost" },
} as const satisfies Record<DesktopRunnerLostReason, ComputerGap>;

/** Why a finished or refused run gave no answer; null while it may still. */
const endedGap = (run: RunView): ComputerGap | null => {
  switch (run.state) {
    case "finished":
      switch (run.outcome) {
        case "completed":
          return null;
        case "limit_reached":
          return { type: "limited", resetsAt: null };
        case "needs_login":
          return { type: "needs_login" };
        case "interrupted":
        case "cancelled":
        case "failed":
        case null:
          return { type: "failed" };
        default:
          run.outcome satisfies never;
          return panic("Unknown desktop runner run outcome");
      }
    case "rejected":
      switch (run.rejectReason) {
        case "harness_limited":
          return { type: "limited", resetsAt: null };
        case "at_capacity":
          return { type: "busy" };
        case "harness_needs_login":
          return { type: "needs_login" };
        case "harness_not_installed":
        case "harness_unsupported":
        case "harness_unavailable":
        case "harness_version_unavailable":
        case "model_unavailable":
        case "policy_unsupported":
          return { type: "harness_unavailable" };
        case "run_too_large":
          return { type: "too_large" };
        case "disk_full":
          return { type: "disk_full" };
        case "unknown_run":
        case "network_policy_unsupported":
        case "folder_busy":
        case "folder_unlinked":
        case "folder_offline":
        case "folder_moved":
        case "folder_protected":
        case "folder_unreadable":
        case null:
          return { type: "failed" };
        default:
          run.rejectReason satisfies never;
          return panic("Unknown desktop runner reject reason");
      }
    case "lost":
      return run.lostReason === null
        ? { type: "lost" }
        : LOST_RUN_GAP[run.lostReason];
    case "assigned":
    case "running":
    case "waiting_for_computer":
      return null;
    default:
      run.state satisfies never;
      return panic("Unknown desktop runner run state");
  }
};

/** What a run without an answer at its deadline says about the computer. */
const outOfTimeGap = ({ state }: RunProgress): ComputerGap => {
  switch (state) {
    // Never picked up: a closed laptop reads as connected for a while.
    case "assigned":
      return { type: "not_reached" };
    case "waiting_for_computer":
    case "lost":
      return { type: "lost" };
    case "running":
    case "finished":
    case "rejected":
    case null:
      return { type: "timed_out" };
    default:
      state satisfies never;
      return panic("Unknown desktop runner run state");
  }
};

const limitChunkSchema = v.looseObject({
  type: v.literal("run.event"),
  chunk: v.looseObject({
    metadata: v.looseObject({
      [CHAT_LOCAL_RUN_LIMIT_METADATA_KEY]: chatLocalRunLimitSchema,
    }),
  }),
});

/** When the limit a run ended on resets, from its last message that says so. */
const limitResetsAt = (messages: readonly unknown[]): string | null => {
  for (const message of messages.toReversed()) {
    const parsed = v.safeParse(limitChunkSchema, message);
    if (parsed.success) {
      return parsed.output.chunk.metadata[CHAT_LOCAL_RUN_LIMIT_METADATA_KEY]
        .resetsAt;
    }
  }
  return null;
};

type StoredRun = {
  deps: CustomerCompletionDeps;
  owner: RunOwner;
  runId: string;
};

/** The stored messages of a finished run, every page of them. */
const storedMessages = async (
  deps: CustomerCompletionDeps,
  owner: RunOwner,
  runId: string,
) => {
  const messages: unknown[] = [];
  let afterSeq = 0;
  for (;;) {
    const page = await deps.control.readEvents({
      owner,
      runId,
      afterSeq,
      limit: EVENT_PAGE,
    });
    if (page.isErr()) {
      return Result.err(page.error);
    }
    pushEach(
      messages,
      page.value.items.map(({ message }) => message),
    );
    if (page.value.nextAfterSeq === null) {
      return Result.ok(messages);
    }
    afterSeq = page.value.nextAfterSeq;
  }
};

/** The gap a run ended with; a reached limit with its reset time, when known. */
const withResetTime = async (
  { deps, owner, runId }: StoredRun,
  gap: ComputerGap,
): Promise<ComputerGap> => {
  if (gap.type !== "limited" || gap.resetsAt !== null) {
    return gap;
  }
  const stored = await storedMessages(deps, owner, runId);
  return stored.isErr()
    ? gap
    : { type: "limited", resetsAt: limitResetsAt(stored.value) };
};

type StartedRun = StoredRun & {
  startedAt: number;
  /** Whether the answer has a schema, whose own check judges an empty one. */
  structured: boolean;
};

/** What an ended run came to: its answer, or why it has none. */
const endedAnswer = async (
  { startedAt, structured, ...stored }: StartedRun,
  run: RunView,
): Promise<DesktopAnswer> => {
  const { deps, owner, runId } = stored;
  const gap = endedGap(run);
  if (gap !== null) {
    return gapAnswer(await withResetTime(stored, gap));
  }
  const messages = await storedMessages(deps, owner, runId);
  if (messages.isErr()) {
    return gapAnswer({ type: "failed" });
  }
  const text = finalText(messages.value).trim();
  let usage: DesktopGeneration["usage"];
  for (const message of messages.value) {
    usage = desktopUsageFromMessage(message) ?? usage;
  }
  return text.length === 0 && !structured
    ? gapAnswer({ type: "invalid_answer" })
    : { type: "answer", text, latencyMs: deps.now() - startedAt, runId, usage };
};

/** How a stop went. */
type StopOutcome =
  /** The run ended, which can be with an answer it finished meanwhile. */
  | { type: "ended"; answer: DesktopAnswer }
  /** Its end was not seen: it takes longer, or the store did not say. */
  | { type: "not_seen" };

const NOT_SEEN = { type: "not_seen" } as const satisfies StopOutcome;

type StopRunOptions = {
  run: StartedRun;
  listener: ReturnType<CustomerCompletionDeps["runBell"]["listen"]>;
  stopMs: number;
};

/**
 * Cancel a run and wait for its end: until then it holds one of the member's
 * places, and would work beside whatever the caller asks next. Takes `stopMs`
 * at most. A computer that is away gets the cancel when it is back, past any
 * bound.
 */
const stopRun = async ({
  run,
  listener,
  stopMs,
}: StopRunOptions): Promise<StopOutcome> => {
  const { deps, owner, runId } = run;
  const cancelOnce = async (signal: AbortSignal) => {
    const first = await deps.control.cancelRun({ owner, runId });
    // The run ID makes the cancel idempotent. Retry a store failure once while
    // there is time, never an explicit terminal outcome.
    return first.isErr() && DatabaseError.is(first.error) && !signal.aborted
      ? await deps.control.cancelRun({ owner, runId })
      : first;
  };
  const settle = async (signal: AbortSignal): Promise<StopOutcome> => {
    const settleBy = deps.now() + stopMs;
    const cancelled = await Result.tryPromise({
      try: async () =>
        await withTimeout(cancelOnce, {
          label: "Cancel desktop completion",
          timeoutMs: Math.min(CANCEL_BUDGET_MS, stopMs),
        }),
      catch: (error: unknown) => error,
    });
    const result = cancelled.isOk() ? cancelled.value : cancelled;
    if (result.isErr()) {
      observeFailure(result.error, {
        sink: CANCEL_FAILED_SINK,
        ctx: { runId },
      });
    }
    // Whether the cancel arrived or not, the run may have ended by itself.
    for (;;) {
      const read = await deps.control.readRun({ owner, runId });
      if (read.isErr() || read.value === null) {
        return NOT_SEEN;
      }
      if (!isOpenRun(read.value)) {
        return { type: "ended", answer: await endedAnswer(run, read.value) };
      }
      const remaining = settleBy - deps.now();
      if (result.isErr() || remaining <= 0) {
        return NOT_SEEN;
      }
      await listener.wait({
        timeoutMs: Math.min(deps.pollMs, remaining),
        signal,
      });
    }
  };
  return await withTimeout(settle, {
    label: STOP_LABEL,
    timeoutMs: stopMs,
  }).catch((error: unknown) => {
    if (TimeoutError.is(error) && error.label === STOP_LABEL) {
      return NOT_SEEN;
    }
    throw error;
  });
};

/**
 * Start one completion on the chosen computer and wait for its answer: the
 * run's bell wakes the wait on whichever API task stored its messages. A run
 * that is not answered by the desktop deadline is stopped, and so is one whose
 * admission is cancelled, which rejects with `CompletionCancelledError`.
 */
const runOnDesktop = async ({
  deps,
  progress,
  owner,
  actionKind,
  computer,
  instructions,
  messages,
  outputSchema,
  signal,
  desktopDeadline,
  stopMs,
}: RunAnswerOptions): Promise<DesktopAnswer> => {
  if (signal.aborted) {
    throw new CompletionCancelledError();
  }
  const startedAt = deps.now();
  const started = await deps.control.startCompletionRun({
    owner,
    desktopId: computer.desktopId,
    harness: computer.harness.id,
    harnessVersion: computer.harness.version,
    model: computer.model,
    reasoningEffort: null,
    instructions,
    messages: messages.map((message) => ({ ...message })),
    maxOpenCompletions: openCompletionCeiling(actionKind),
    ...(outputSchema === null ? {} : { outputSchema }),
  });
  if (started.isErr()) {
    return gapAnswer({ type: "failed" });
  }
  const outcome = started.value;
  switch (outcome.type) {
    case "assigned":
      deps.session?.began();
      break;
    case "no_computer":
      return gapAnswer({ type: "went_away" });
    case "harness_unavailable":
    case "model_unavailable":
    case "reasoning_effort_unavailable":
      return gapAnswer({ type: "harness_unavailable" });
    case "too_large":
      return gapAnswer({ type: "too_large" });
    case "completion_busy":
      return gapAnswer({ type: "busy" });
    default:
      outcome satisfies never;
      return panic("Unknown completion run start outcome");
  }
  const { runId } = outcome;
  const run: StartedRun = {
    deps,
    owner,
    runId,
    startedAt,
    structured: outputSchema !== null,
  };
  const listener = deps.runBell.listen(runId);
  const stop = async () => await stopRun({ run, listener, stopMs });
  /** The end of a run stopped at its deadline or for a store that failed. */
  const stopFor = async (gap: ComputerGap): Promise<DesktopAnswer> => {
    const stopped = await stop();
    if (stopped.type === "not_seen") {
      return gapAnswer(gap);
    }
    const { answer } = stopped;
    // The stop itself ends a run as cancelled or failed: that says nothing.
    return answer.type === "gap" && answer.gap.type === "failed"
      ? gapAnswer(gap)
      : answer;
  };
  // Read each time: the admission can be cancelled while the run is awaited,
  // which the check before the start cannot narrow away.
  const aborted = () => signal.aborted;
  try {
    if (deps.runTaken !== undefined) {
      const { runTaken } = deps;
      const kept = await Result.tryPromise({
        try: async () => await runTaken(runId),
        catch: (error: unknown) => error,
      });
      if (kept.isErr()) {
        await stop();
        throw kept.error;
      }
      if (kept.value !== null) {
        await stop();
        return gapAnswer(kept.value);
      }
    }
    for (;;) {
      if (aborted()) {
        await stop();
        throw new CompletionCancelledError();
      }
      const left = desktopDeadline - deps.now();
      if (left <= 0) {
        return await stopFor(outOfTimeGap(progress));
      }
      // A store that does not answer holds up neither an abort nor the
      // deadline, which the next pass reads.
      const read = await withTimeout(
        async () => await deps.control.readRun({ owner, runId }),
        {
          label: "Read desktop completion",
          signal,
          timeoutMs: Math.max(1, left),
        },
      ).catch((error: unknown) => {
        if (aborted() || TimeoutError.is(error)) {
          return "unanswered" as const;
        }
        throw error;
      });
      if (read === "unanswered") {
        continue;
      }
      const current = read.isOk() ? read.value : null;
      if (current === null) {
        return await stopFor({ type: "failed" });
      }
      progress.state = current.state;
      if (!isOpenRun(current)) {
        return await endedAnswer(run, current);
      }
      const remaining = desktopDeadline - deps.now();
      if (remaining > 0) {
        await listener.wait({
          timeoutMs: Math.min(deps.pollMs, remaining),
          signal,
        });
      }
    }
  } finally {
    listener.close();
  }
};

type OwnedOptions = {
  admission: {
    userId: RunOwner["userId"] | null;
    organizationId: RunOwner["organizationId"];
    actionKind: ActionKind;
    signal: AbortSignal;
  };
  analytics?:
    | {
        captureDesktopGeneration?: (generation: DesktopGeneration) => void;
      }
    | undefined;
  abortSignal?: AbortSignal | undefined;
  messages?: ModelMessage[] | undefined;
  prompt?: string | undefined;
  system?: string | undefined;
  /**
   * What the computer is asked instead, for a call whose cloud model has tools
   * a completion has not. Built only once a computer takes the call.
   */
  onComputer?: (() => Promise<Result<ComputerRequest, Error>>) | undefined;
} & CallCloudOptions;

/** The text of one completion: its instructions and its messages. */
export type ComputerRequest = {
  system: string | undefined;
  messages: ModelMessage[];
};

/** The messages a completion answers, from the caller's prompt or messages. */
const completionMessages = (options: OwnedOptions): ModelMessage[] =>
  options.messages ??
  (options.prompt === undefined
    ? []
    : [{ role: "user", content: options.prompt }]);

/** The call as the computer gets it. */
const askedOfComputer = async <TOptions extends OwnedOptions>(
  options: TOptions,
): Promise<Omit<TOptions, "prompt"> & ComputerRequest> => {
  const { prompt: _prompt, ...rest } = options;
  if (options.onComputer === undefined) {
    return {
      ...rest,
      system: options.system,
      messages: completionMessages(options),
    };
  }
  const asked = await options.onComputer();
  if (Result.isError(asked)) {
    throw asked.error;
  }
  return { ...rest, ...asked.value };
};

/** Whether the member's computer takes this call, as the request's session keeps it. */
const computerSideOf = async (
  deps: CustomerCompletionDeps,
  options: OwnedOptions,
): Promise<ComputerSide> => {
  const { actionKind, organizationId, userId } = options.admission;
  const standing = standingGap({ actionKind, userId });
  if (standing !== null) {
    return { type: "gap", gap: standing };
  }
  // Only what a completion carries goes to a computer: text messages.
  const messages = completionMessages(options);
  if (messages.length === 0 || !messages.every(isTextOnly)) {
    return { type: "gap", gap: { type: "not_text" } };
  }
  const { session, ...read } = deps;
  const choose = async () =>
    await actionComputerSide(read, { actionKind, userId, organizationId });
  return session === undefined
    ? await choose()
    : await session.computer(choose);
};

/**
 * Both desktop attempts share one budget, including target selection. With a
 * usable cloud model it leaves the cloud the rest of the caller's deadline;
 * without one the computer has all of it.
 */
const completionBudget = (
  deps: CustomerCompletionDeps,
  deadlineMs: number | undefined,
  cloud: CloudSide,
) => {
  const start = deps.now();
  const wholeDeadline =
    deadlineMs === undefined ? Infinity : start + deadlineMs;
  const cloudAnswers = cloud.type === "usable";
  const desktopDeadline =
    start +
    (cloudAnswers
      ? Math.min(deps.answerMs, (deadlineMs ?? Infinity) / 2)
      : (deadlineMs ?? REQUEST_ANSWER_MS));
  return {
    desktopDeadline,
    // What the stop takes, the caller waits longer or the cloud has less.
    stopMs: Math.max(
      1,
      Math.min(STOP_BUDGET_MS, Math.floor((deadlineMs ?? Infinity) / 8)),
    ),
    canStartDesktop: () =>
      !cloudAnswers || wholeDeadline - deps.now() >= MIN_DESKTOP_REMAINING_MS,
    cloudDeadline: () => {
      if (deadlineMs === undefined) {
        return undefined;
      }
      const remaining = Math.floor(wholeDeadline - deps.now());
      if (remaining <= 0) {
        throw new ModelDeadlineExceededError({ deadlineMs });
      }
      return remaining;
    },
  };
};

/** The cloud side of a call, and the time each place has for it. */
const startCall = async (
  deps: CustomerCompletionDeps,
  options: OwnedOptions & { deadlineMs?: number | undefined },
): Promise<{
  budget: ReturnType<typeof completionBudget>;
  cloud: SettledCloudSide;
}> => {
  const cloud = cloudSideOfCall(deps.readCloud, options);
  const budget = completionBudget(deps, options.deadlineMs, cloud);
  return {
    budget,
    cloud: await withGenerationDeadline(
      { deadlineMs: budget.cloudDeadline() },
      async () => await settleCloudSide(deps, cloud, options.admission),
    ),
  };
};

const desktopRecord = (
  actionKind: ActionKind,
  computer: MemberComputer,
  runId: string,
): AIExecutionRecord => ({
  target: "desktop",
  actionKind,
  harness: computer.harness.id,
  model: computer.model,
  desktopId: computer.desktopId,
  runId,
});

/** The record of a cloud answer; the refusal when nothing can answer. */
const cloudRecord = (
  options: OwnedOptions,
  place: PlaceWithoutComputer,
): AIExecutionRecord => {
  if (place.type === "none") {
    throw place.refusal;
  }
  return {
    target: "cloud",
    actionKind: options.admission.actionKind,
    model: options.modelId ?? options.task,
    fallbackReason: recordedReason(place.gap),
  };
};

/** Where a call goes that its chosen computer did not answer. */
const afterComputer = async (
  deps: CustomerCompletionDeps,
  gap: ComputerGap,
  cloud: SettledCloudSide,
): Promise<PlaceWithoutComputer> => {
  const place = placeWithoutComputer(gap, cloud);
  if (place.type === "none" || deps.beforeFallback === undefined) {
    return place;
  }
  const allowed = await deps.beforeFallback(gap);
  return Result.isError(allowed)
    ? { type: "none", refusal: allowed.error }
    : place;
};

/** The run id of the newest completion an answer came from. */
type DesktopResult<TValue> = {
  value: TValue;
  harness: AgentHarness;
  runId: string;
};

export type CustomerTextResult = {
  text: string;
  execution: AIExecutionRecord;
};

/**
 * The refusal of a call nothing can run, as a result: this owner rejects with
 * it. Any other failure still rejects.
 */
export const refusedOr = async <T>(
  call: () => Promise<Result<T, ActionUnavailableError>>,
): Promise<Result<T, ActionUnavailableError>> => {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ActionUnavailableError) {
      return Result.err(error);
    }
    throw error;
  }
};

/**
 * Generate a customer action's text: on the member's computer when it can
 * take it, otherwise with `generateTanStackTextForTask` and the same options.
 */
export const generateCustomerText = async (
  options: Parameters<typeof generateTanStackTextForTask>[0] & OwnedOptions,
  deps: CustomerTextDeps,
): Promise<CustomerTextResult> => {
  const result = await generateCustomerTextOnce(options, deps);
  deps.session?.record(result.execution);
  return result;
};

const generateCustomerTextOnce = async (
  options: Parameters<typeof generateTanStackTextForTask>[0] & OwnedOptions,
  deps: CustomerTextDeps,
): Promise<CustomerTextResult> => {
  const { budget, cloud } = await startCall(deps, options);
  const withoutComputer = async (
    place: PlaceWithoutComputer,
  ): Promise<CustomerTextResult> => {
    const execution = cloudRecord(options, place);
    return {
      text: await deps.generateText({
        ...options,
        deadlineMs: budget.cloudDeadline(),
      }),
      execution,
    };
  };
  const place = await decideActionPlace({
    cloud,
    readComputer: async () =>
      await withGenerationDeadline(
        { deadlineMs: budget.cloudDeadline() },
        async () => await computerSideOf(deps, options),
      ),
  });
  if (place.type !== "computer") {
    return await withoutComputer(place);
  }
  const { computer } = place;
  const answered = await runOnDesktopWithRecord({
    deps,
    options: await askedOfComputer(options),
    computer,
    outputSchema: null,
    budget,
  });
  if (answered.type === "gap") {
    stopOnGap(deps, answered.gap);
    return await withoutComputer(
      await afterComputer(deps, answered.gap, cloud),
    );
  }
  return {
    text: answered.result.value,
    execution: desktopRecord(
      options.admission.actionKind,
      computer,
      answered.result.runId,
    ),
  };
};

/**
 * Whether a computer gap ends the computer's part in a shared request session.
 * Every gap type is decided here so a new gap cannot be forgotten:
 * - It does when the member turned agents off, or the computer hit its limit or
 *   stopped answering. `lost` counts too, also for an unlinked
 *   computer: a `CompletionSession` keeps the one computer it chose, so asking
 *   it again would only fail.
 * - It does not when the gap may be this call's alone: its input or action, a
 *   model or harness only it needs, a busy computer, or an answer that did not
 *   fit the schema.
 */
const GAP_STOPS_COMPUTER = {
  no_desktop_path: false,
  no_acting_member: false,
  not_text: false,
  organization_off: false,
  feature_off: true,
  policy_unreadable: false,
  computers_unreadable: true,
  not_connected: true,
  busy: false,
  needs_login: false,
  limited: true,
  harness_unavailable: false,
  went_away: true,
  not_reached: true,
  lost: true,
  stopped_by_member: true,
  failed: true,
  too_large: false,
  disk_full: true,
  timed_out: true,
  invalid_answer: false,
} as const satisfies Record<ComputerGap["type"], boolean>;

const stopOnGap = (deps: CustomerCompletionDeps, gap: ComputerGap) => {
  if (GAP_STOPS_COMPUTER[gap.type]) {
    deps.session?.stop(gap);
  }
};

/**
 * One request that asks the model several times. Its first call picks the
 * member's computer (one computer and harness) or finds that none takes it.
 * Later calls keep that; once the computer stops serving the request, no
 * later call goes to it, nor to a second computer.
 */
export type CompletionSession = KeptComputer & {
  /** The computer stopped serving this request. */
  stop: (gap: ComputerGap) => void;
  /** The computer took a run of this request, whatever comes of it. */
  began: () => void;
  hasBegun: () => boolean;
  /** One call finished, with where it ran. */
  record: (execution: AIExecutionRecord) => void;
  /** Where the request's calls ran so far; null before any call. */
  ranOn: () => AIRanOnAcrossCalls | null;
  /** Every call's record, in the order the calls finished. */
  executions: () => readonly AIExecutionRecord[];
};

type CompletionSessionOptions = {
  /**
   * Whether a computer found full is what the request keeps, or each call
   * asks again until one is chosen.
   */
  whenFull?: "keep" | "ask-again";
};

export const createCompletionSession = ({
  whenFull = "keep",
}: CompletionSessionOptions = {}): CompletionSession => {
  // Read after each await: another call of the request may stop the
  // computer while this one waits for the choice.
  const state: {
    chosen: Promise<ComputerSide> | null;
    stopped: ComputerGap | null;
    began: boolean;
  } = { chosen: null, stopped: null, began: false };
  const executions: AIExecutionRecord[] = [];
  const stopped = (): ComputerSide | null =>
    state.stopped === null ? null : { type: "gap", gap: state.stopped };
  return {
    computer: async (choose) => {
      const before = stopped();
      if (before !== null) {
        return before;
      }
      state.chosen ??= choose();
      const chosen = await state.chosen;
      if (
        whenFull === "ask-again" &&
        chosen.type === "gap" &&
        chosen.gap.type === "busy"
      ) {
        state.chosen = null;
      }
      return stopped() ?? chosen;
    },
    stop: (gap) => {
      state.stopped ??= gap;
    },
    began: () => {
      state.began = true;
    },
    hasBegun: () => state.began,
    record: (execution) => {
      executions.push(execution);
    },
    ranOn: () => ranOnAcrossCalls(executions),
    executions: () => executions,
  };
};

/**
 * The collaborators of one request's calls, which share one session: a check
 * whether anything can run the action, and the run that follows it.
 */
export const completionDepsOfRequest = <TDeps extends CustomerCompletionDeps>(
  depsFor: (safeDb: SafeDb) => TDeps,
) => {
  const session = createCompletionSession();
  return (safeDb: SafeDb) => ({ ...depsFor(safeDb), session });
};

const samePlace = (left: AIRanOn, right: AIRanOn) =>
  left.target === right.target &&
  (left.target === "cloud" ||
    (right.target === "desktop" && left.harness === right.harness));

/** Where several calls ran: their one place, or every place they used. */
const ranOnAcrossCalls = (
  executions: readonly AIExecutionRecord[],
): AIRanOnAcrossCalls | null => {
  const places: AIRanOn[] = [];
  for (const execution of executions) {
    const place = ranOnOf(execution);
    if (!places.some((known) => samePlace(known, place))) {
      places.push(place);
    }
  }
  const calls = {
    desktop: executions.filter(({ target }) => target === "desktop").length,
    cloud: executions.filter(({ target }) => target === "cloud").length,
  };
  const [only, ...others] = places;
  if (only === undefined) {
    return null;
  }
  return others.length === 0 ? only : { target: "mixed", places, calls };
};

/** Where an action's answer came from, as its response tells the member. */
export const ranOnOf = (execution: AIExecutionRecord): AIRanOn =>
  execution.target === "desktop"
    ? { target: "desktop", harness: execution.harness }
    : { target: "cloud" };

export type CustomerObjectResult<TOutput> = {
  object: TOutput;
  execution: AIExecutionRecord;
};

const FENCE = "```";

/** The answer inside a Markdown code fence (optionally marked json), or as is. */
const unfenced = (text: string): string => {
  const trimmed = text.trim();
  if (
    trimmed.length < FENCE.length * 2 ||
    !trimmed.startsWith(FENCE) ||
    !trimmed.endsWith(FENCE)
  ) {
    return text;
  }
  const inner = trimmed.slice(FENCE.length, -FENCE.length);
  return (inner.startsWith("json") ? inner.slice("json".length) : inner).trim();
};

/** A model's answer read as JSON, with a fence around it tolerated. */
const parseAnswer = (text: string) =>
  Result.try((): unknown => JSON.parse(unfenced(text)));

/** The note a computer gets when its answer did not match the schema. */
const repairNote = (problem: string) =>
  `${problem} Answer again with only the JSON the schema describes.`;

/**
 * Generate a customer action's structured answer: on the member's computer
 * when it can take it, validated against `outputSchema` with one repair turn,
 * otherwise with `generateTanStackObjectForTask` and the same options.
 */
export const generateCustomerObject = async <TSchema extends v.GenericSchema>(
  options: Parameters<typeof generateTanStackObjectForTask<TSchema>>[0] &
    OwnedOptions,
  deps: CustomerObjectDeps,
): Promise<CustomerObjectResult<v.InferOutput<TSchema>>> => {
  const result = await generateCustomerObjectOnce(options, deps);
  deps.session?.record(result.execution);
  return result;
};

const generateCustomerObjectOnce = async <TSchema extends v.GenericSchema>(
  options: Parameters<typeof generateTanStackObjectForTask<TSchema>>[0] &
    OwnedOptions,
  deps: CustomerObjectDeps,
): Promise<CustomerObjectResult<v.InferOutput<TSchema>>> => {
  const { budget, cloud } = await startCall(deps, options);
  const withoutComputer = async (
    place: PlaceWithoutComputer,
  ): Promise<CustomerObjectResult<v.InferOutput<TSchema>>> => {
    const execution = cloudRecord(options, place);
    return {
      object: await deps.generateObject({
        ...options,
        deadlineMs: budget.cloudDeadline(),
      }),
      execution,
    };
  };
  const place = await decideActionPlace({
    cloud,
    readComputer: async () =>
      await withGenerationDeadline(
        { deadlineMs: budget.cloudDeadline() },
        async () => await computerSideOf(deps, options),
      ),
  });
  if (place.type !== "computer") {
    return await withoutComputer(place);
  }
  const { computer } = place;
  const jsonSchema = toTanStackValibotSchema(options.outputSchema)[
    "~standard"
  ].jsonSchema.input({
    target: "draft-07",
  });
  const onComputer = await askedOfComputer(options);
  type Attempt =
    | { type: "valid"; object: v.InferOutput<TSchema>; runId: string }
    | { type: "invalid"; text: string; problem: string }
    | { type: "gap"; gap: ComputerGap };
  const attempt = async (messages: ModelMessage[]): Promise<Attempt> => {
    const answered = await runOnDesktopWithRecord({
      deps,
      options: { ...onComputer, messages },
      computer,
      outputSchema: jsonSchema,
      budget,
    });
    if (answered.type === "gap") {
      return answered;
    }
    const text = answered.result.value;
    const parsed = parseAnswer(text);
    if (parsed.isErr()) {
      return {
        type: "invalid",
        text,
        problem: "That answer is not valid JSON.",
      };
    }
    const checked = v.safeParse(options.outputSchema, parsed.value);
    return checked.success
      ? { type: "valid", object: checked.output, runId: answered.result.runId }
      : {
          type: "invalid",
          text,
          problem: `That answer does not match the required JSON schema (${checked.issues
            .slice(0, 5)
            .map((issue) => issue.message)
            .join("; ")}).`,
        };
  };
  const asked = onComputer.messages;
  const first = await attempt(asked);
  // One repair turn on the same computer, told what did not match.
  const settled =
    first.type === "invalid"
      ? await attempt([
          ...asked,
          ...(first.text === ""
            ? []
            : [{ role: "assistant" as const, content: first.text }]),
          { role: "user", content: repairNote(first.problem) },
        ])
      : first;
  switch (settled.type) {
    case "valid":
      return {
        object: settled.object,
        execution: desktopRecord(
          options.admission.actionKind,
          computer,
          settled.runId,
        ),
      };
    case "gap":
      stopOnGap(deps, settled.gap);
      return await withoutComputer(
        await afterComputer(deps, settled.gap, cloud),
      );
    case "invalid":
      return await withoutComputer(
        await afterComputer(deps, { type: "invalid_answer" }, cloud),
      );
    default:
      settled satisfies never;
      return panic("Unknown structured completion attempt");
  }
};

type RecordedAnswer =
  | { type: "answer"; result: DesktopResult<string> }
  | { type: "gap"; gap: ComputerGap };

type RunOnDesktopOptions = {
  deps: CustomerCompletionDeps;
  options: OwnedOptions;
  computer: MemberComputer;
  outputSchema: Readonly<Record<string, unknown>> | null;
  budget: ReturnType<typeof completionBudget>;
};

const runOnDesktopWithRecord = async ({
  deps,
  options,
  computer,
  outputSchema,
  budget,
}: RunOnDesktopOptions): Promise<RecordedAnswer> => {
  const { admission } = options;
  const progress: RunProgress = { state: null };
  if (admission.userId === null) {
    return gapAnswer({ type: "no_acting_member" });
  }
  const owner = {
    userId: admission.userId,
    organizationId: admission.organizationId,
  };
  const callerAborted = () =>
    admission.signal.aborted || options.abortSignal?.aborted === true;
  if (callerAborted()) {
    throw new CompletionCancelledError();
  }
  const timeLeft = () =>
    budget.canStartDesktop()
      ? Math.floor(budget.desktopDeadline - deps.now())
      : 0;
  const { beforeRun } = deps;
  if (beforeRun !== undefined) {
    const deadlineMs = timeLeft();
    const stopped =
      deadlineMs <= 0
        ? Result.ok(null)
        : await withGenerationDeadline({ deadlineMs }, async () => beforeRun());
    if (Result.isError(stopped)) {
      throw stopped.error;
    }
    if (stopped.value !== null) {
      return gapAnswer(stopped.value);
    }
  }
  const timeoutMs = timeLeft();
  if (timeoutMs <= 0) {
    return gapAnswer({ type: "timed_out" });
  }
  // The run stops itself at the desktop deadline. The bound past it is for a
  // store that does not answer.
  const answered = await withTimeout(
    async (signal) =>
      await runOnDesktop({
        deps,
        progress,
        owner,
        actionKind: admission.actionKind,
        computer,
        instructions: options.system ?? "",
        messages: completionMessages(options),
        outputSchema,
        signal: AbortSignal.any([
          admission.signal,
          signal,
          ...(options.abortSignal === undefined ? [] : [options.abortSignal]),
        ]),
        desktopDeadline: budget.desktopDeadline,
        stopMs: budget.stopMs,
      }),
    { label: DESKTOP_DEADLINE_LABEL, timeoutMs: timeoutMs + budget.stopMs },
  ).catch((error: unknown): DesktopAnswer => {
    if (callerAborted()) {
      throw new CompletionCancelledError();
    }
    if (TimeoutError.is(error) && error.label === DESKTOP_DEADLINE_LABEL) {
      return gapAnswer(outOfTimeGap(progress));
    }
    throw error;
  });
  if (answered.type === "gap") {
    return answered;
  }
  options.analytics?.captureDesktopGeneration?.({
    runId: answered.runId,
    harness: computer.harness.id,
    model: computer.model,
    latencyMs: answered.latencyMs,
    usage: answered.usage,
  });
  return {
    type: "answer",
    result: {
      value: answered.text,
      harness: computer.harness.id,
      runId: answered.runId,
    },
  };
};
