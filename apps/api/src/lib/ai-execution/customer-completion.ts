import type { ModelMessage } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import type { AgentHarness } from "@stll/api-contract/agent-harness";
import type {
  AIRanOn,
  AIRanOnAcrossCalls,
} from "@stll/api-contract/ai-execution";
import type { DesktopAIActionPolicy } from "@stll/api-contract/desktop-ai-actions";
import type { DesktopRunnerHarnessReport } from "@stll/api-contract/desktop-runner";
import { pushEach } from "@stll/collections";
import { TimeoutError, withTimeout } from "@stll/concurrency/with-timeout";

import type { SafeDb } from "@/api/db/safe-db-types";
import { readDesktopAIActionPolicy } from "@/api/lib/ai-execution/desktop-ai-actions";
import {
  generateArtefact,
  readUnsourcedArtefact,
} from "@/api/lib/ai-generation/provenance";
import type { SafeId } from "@/api/lib/branded-types";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import type { DesktopRunnerRunBell } from "@/api/lib/desktop-runner/doorbell";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import {
  MAX_OPEN_COMPLETIONS_PER_MEMBER,
  type MemberRunner,
  type RunOwner,
} from "@/api/lib/desktop-runner/store";
import { ModelDeadlineExceededError } from "@/api/lib/errors/provider-call-error";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  ACTION_DESKTOP_PATHS,
  type AIExecutionRecord,
} from "@/api/lib/rate-limit/action-desktop-paths";
import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";
import {
  generateTanStackObjectForTask,
  type generateTanStackTextForTask,
  withGenerationDeadline,
} from "@/api/lib/tanstack-ai-generate";
import { toTanStackValibotSchema } from "@/api/lib/tanstack-ai-schema";

/**
 * The owner of a customer AI action's completion: it runs the action on the
 * acting member's connected computer, through the coding-agent subscription
 * signed in there, whenever the action's kind runs as a completion
 * (`ACTION_DESKTOP_PATHS`), the organization prefers it and a ready harness
 * takes completions; otherwise, and whenever the computer cannot answer in
 * time or validly, in the cloud. Nothing waits for a computer: every
 * fallback is immediate and recorded with its reason.
 */

type FallbackReason = Extract<
  AIExecutionRecord,
  { target: "cloud" }
>["fallbackReason"];

/** How long a completion's answer is awaited once started, accepted or not. */
const COMPLETION_ANSWER_MS = 90_000;
const MIN_DESKTOP_REMAINING_MS = 2000;
const CANCEL_BUDGET_MS = 250;
const DESKTOP_DEADLINE_LABEL = "Desktop completion";

/** Between reads of a run when no ring arrives (a missed ring, another task). */
const COMPLETION_POLL_MS = 1000;

/** Messages of a completion's events read per page. */
const EVENT_PAGE = 500;

type ReadyHarness = Extract<DesktopRunnerHarnessReport, { state: "ready" }>;

export type DesktopChoice =
  | {
      type: "desktop";
      desktopId: string;
      harness: ReadyHarness;
      model: string;
    }
  | { type: "cloud"; reason: FallbackReason };

const cloud = (reason: FallbackReason): DesktopChoice => ({
  type: "cloud",
  reason,
});

/**
 * Where an action runs, from what the member's computers report now. The
 * newest connected computer goes first, and on it the harnesses in the
 * contract's order; a harness must be ready, take completions and offer a
 * model (its default one is asked for).
 */
export const chooseCompletionTarget = ({
  actionKind,
  userId,
  policy,
  runners,
  openCompletions,
}: {
  actionKind: ActionKind;
  userId: RunOwner["userId"] | null;
  policy: DesktopAIActionPolicy;
  runners: readonly MemberRunner[];
  openCompletions: number;
}): DesktopChoice => {
  if (ACTION_DESKTOP_PATHS[actionKind].mode !== "completion") {
    return cloud("no_desktop_path");
  }
  if (userId === null) {
    return cloud("no_acting_member");
  }
  if (policy === "off") {
    return cloud("organization_disallows");
  }
  const connected = runners.filter((runner) => runner.connected);
  if (connected.length === 0) {
    return cloud("desktop_not_connected");
  }
  if (openCompletions >= MAX_OPEN_COMPLETIONS_PER_MEMBER) {
    return cloud("desktop_busy");
  }
  // Automatic background completions stay locked to harnesses with native
  // structured-output enforcement (`codex` and `claude-code`).
  const DESKTOP_COMPLETION_HARNESSES = ["codex", "claude-code"] as const;
  let limited = false;
  for (const runner of connected) {
    for (const id of DESKTOP_COMPLETION_HARNESSES) {
      const report = runner.harnesses.find((harness) => harness.id === id);
      if (report?.state === "limit_until") {
        limited = true;
      }
      if (
        report?.state !== "ready" ||
        !report.capabilities.includes("completion")
      ) {
        continue;
      }
      const model =
        report.models.find(({ isDefault }) => isDefault === true) ??
        report.models.at(0);
      if (model !== undefined) {
        return {
          type: "desktop",
          desktopId: runner.desktopId,
          harness: report,
          model: model.id,
        };
      }
    }
  }
  return cloud(limited ? "harness_limited" : "harness_unavailable");
};

/** A message's content as a completion carries it: text only. */
const isTextOnly = (message: ModelMessage) =>
  typeof message.content === "string" ||
  (Array.isArray(message.content) &&
    message.content.every((part) => part.type === "text"));

/**
 * What one desktop completion came to: its final message's text, or why the
 * caller answers from the cloud instead.
 */
type DesktopAnswer =
  | { type: "answer"; text: string; latencyMs: number; runId: string }
  | { type: "fallback"; reason: FallbackReason };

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
export type CustomerCompletionDeps = {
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
  readPolicy: (
    organizationId: RunOwner["organizationId"],
  ) => Promise<DesktopAIActionPolicy>;
  now: () => number;
  answerMs: number;
  pollMs: number;
  /**
   * The request these calls belong to, when it asks the model more than once:
   * its first call picks the place and later calls keep it.
   */
  session?: CompletionSession | undefined;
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
    control,
    runBell,
    // An unreadable policy keeps the action in the cloud.
    readPolicy: async (organizationId: SafeId<"organization">) =>
      (await readDesktopAIActionPolicy(safeDb, organizationId)).unwrapOr("off"),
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

type RunAnswerOptions = {
  deps: CustomerCompletionDeps;
  owner: RunOwner;
  choice: Extract<DesktopChoice, { type: "desktop" }>;
  instructions: string;
  messages: readonly ModelMessage[];
  outputSchema: Readonly<Record<string, unknown>> | null;
  signal: AbortSignal;
  desktopDeadline: number;
};

/** Why a finished or refused run is answered from the cloud. */
const endedReason = (
  run: NonNullable<
    Awaited<
      ReturnType<CustomerCompletionDeps["control"]["readRun"]>
    > extends Result<infer TRun, unknown>
      ? TRun
      : never
  >,
): FallbackReason | null => {
  switch (run.state) {
    case "finished":
      switch (run.outcome) {
        case "completed":
          return null;
        case "limit_reached":
          return "harness_limited";
        case "needs_login":
          return "harness_unavailable";
        case "interrupted":
        case "cancelled":
        case "failed":
        case null:
          return "desktop_refused";
        default:
          run.outcome satisfies never;
          return panic("Unknown desktop runner run outcome");
      }
    case "rejected":
      switch (run.rejectReason) {
        case "harness_limited":
          return "harness_limited";
        case "at_capacity":
          return "desktop_busy";
        case "harness_not_installed":
        case "harness_needs_login":
        case "harness_unsupported":
        case "harness_unavailable":
        case "harness_version_unavailable":
        case "model_unavailable":
        case "policy_unsupported":
          return "harness_unavailable";
        case "run_too_large":
        case "unknown_run":
        case "network_policy_unsupported":
        case "folder_busy":
        case "folder_unlinked":
        case "folder_offline":
        case "folder_moved":
        case "folder_protected":
        case "folder_unreadable":
        case null:
          return "desktop_refused";
        default:
          run.rejectReason satisfies never;
          return panic("Unknown desktop runner reject reason");
      }
    case "lost":
      return "desktop_refused";
    case "assigned":
    case "running":
    case "waiting_for_computer":
      return null;
    default:
      run.state satisfies never;
      return panic("Unknown desktop runner run state");
  }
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

/**
 * Start one completion on the chosen computer and wait for its answer: the
 * run's bell wakes the wait on whichever API task stored its messages. A run
 * that is not answered by the desktop deadline is cancelled, and so is one whose
 * admission is cancelled, which rejects with `CompletionCancelledError`.
 */
const runOnDesktop = async ({
  deps,
  owner,
  choice,
  instructions,
  messages,
  outputSchema,
  signal,
  desktopDeadline,
}: RunAnswerOptions): Promise<DesktopAnswer> => {
  if (signal.aborted) {
    throw new CompletionCancelledError();
  }
  const startedAt = deps.now();
  const started = await deps.control.startCompletionRun({
    owner,
    desktopId: choice.desktopId,
    harness: choice.harness.id,
    harnessVersion: choice.harness.version,
    model: choice.model,
    reasoningEffort: null,
    instructions,
    messages: messages.map((message) => ({ ...message })),
    ...(outputSchema === null ? {} : { outputSchema }),
  });
  if (started.isErr()) {
    return { type: "fallback", reason: "desktop_refused" };
  }
  const outcome = started.value;
  switch (outcome.type) {
    case "assigned":
      break;
    case "no_computer":
      return { type: "fallback", reason: "desktop_not_connected" };
    case "harness_unavailable":
    case "model_unavailable":
    case "reasoning_effort_unavailable":
      return { type: "fallback", reason: "harness_unavailable" };
    case "too_large":
      return { type: "fallback", reason: "desktop_refused" };
    case "completion_busy":
      return { type: "fallback", reason: "desktop_busy" };
    default:
      outcome satisfies never;
      return panic("Unknown completion run start outcome");
  }
  const { runId } = outcome;
  const cancel = async () => {
    const cancelled = await Result.tryPromise({
      try: async () =>
        await withTimeout(
          async (retrySignal) => {
            const first = await deps.control.cancelRun({ owner, runId });
            // The run ID makes the cancel idempotent. Retry a store failure
            // once while there is time, never an explicit terminal outcome.
            return first.isErr() &&
              DatabaseError.is(first.error) &&
              !retrySignal.aborted
              ? await deps.control.cancelRun({ owner, runId })
              : first;
          },
          { label: "Cancel desktop completion", timeoutMs: CANCEL_BUDGET_MS },
        ),
      catch: (error: unknown) => error,
    });
    const result = cancelled.isOk() ? cancelled.value : cancelled;
    if (result.isErr()) {
      observeFailure(result.error, {
        sink: CANCEL_FAILED_SINK,
        ctx: { runId },
      });
    }
  };
  // Read each time: the admission can be cancelled while the run is awaited,
  // which the check before the start cannot narrow away.
  const aborted = () => signal.aborted;
  const listener = deps.runBell.listen(runId);
  try {
    for (;;) {
      if (aborted()) {
        await cancel();
        throw new CompletionCancelledError();
      }
      if (desktopDeadline <= deps.now()) {
        await cancel();
        return { type: "fallback", reason: "desktop_refused" };
      }
      const read = await deps.control.readRun({ owner, runId });
      const run = read.isOk() ? read.value : null;
      if (run === null) {
        await cancel();
        return { type: "fallback", reason: "desktop_refused" };
      }
      const ended = endedReason(run);
      if (ended !== null) {
        return { type: "fallback", reason: ended };
      }
      if (run.state === "finished") {
        const stored = await storedMessages(deps, owner, runId);
        if (stored.isErr()) {
          return { type: "fallback", reason: "desktop_refused" };
        }
        const text = finalText(stored.value).trim();
        return text.length === 0 && outputSchema === null
          ? { type: "fallback", reason: "invalid_result" }
          : {
              type: "answer",
              text,
              latencyMs: deps.now() - startedAt,
              runId,
            };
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
        captureDesktopGeneration?: (generation: {
          harness: string;
          model: string;
          latencyMs: number;
        }) => void;
      }
    | undefined;
  abortSignal?: AbortSignal | undefined;
  messages?: ModelMessage[] | undefined;
  prompt?: string | undefined;
  system?: string | undefined;
  modelId?: string | undefined;
  task: string;
};

/** The messages a completion answers, from the caller's prompt or messages. */
const completionMessages = (options: OwnedOptions): ModelMessage[] =>
  options.messages ??
  (options.prompt === undefined
    ? []
    : [{ role: "user", content: options.prompt }]);

type Decided =
  | { type: "desktop"; choice: Extract<DesktopChoice, { type: "desktop" }> }
  | { type: "cloud"; reason: FallbackReason };

const decide = async (
  deps: CustomerCompletionDeps,
  options: OwnedOptions,
): Promise<Decided> => {
  const { admission } = options;
  const messages = completionMessages(options);
  const owner = admission.userId;
  if (ACTION_DESKTOP_PATHS[admission.actionKind].mode !== "completion") {
    return { type: "cloud", reason: "no_desktop_path" };
  }
  if (owner === null) {
    return { type: "cloud", reason: "no_acting_member" };
  }
  // Only what a completion carries goes to a computer: text messages.
  if (messages.length === 0 || !messages.every(isTextOnly)) {
    return { type: "cloud", reason: "harness_unavailable" };
  }
  return deps.session === undefined
    ? await choosePlace(deps, admission, owner)
    : await deps.session.place(
        async () => await choosePlace(deps, admission, owner),
      );
};

/** Where a request's calls go: the member's computer, or why the cloud. */
const choosePlace = async (
  deps: CustomerCompletionDeps,
  admission: OwnedOptions["admission"],
  owner: NonNullable<OwnedOptions["admission"]["userId"]>,
): Promise<Decided> => {
  const runOwner = { userId: owner, organizationId: admission.organizationId };
  const policy = await deps.readPolicy(admission.organizationId);
  if (policy === "off") {
    return { type: "cloud", reason: "organization_disallows" };
  }
  const [runners, open] = await Promise.all([
    deps.control.readMemberRunners({ owner: runOwner }),
    deps.control.countOpenCompletionRuns({ owner: runOwner }),
  ]);
  // The computers or their load cannot be read: no computer is relied on.
  if (runners.isErr() || open.isErr()) {
    return { type: "cloud", reason: "desktop_not_connected" };
  }
  const choice = chooseCompletionTarget({
    actionKind: admission.actionKind,
    userId: owner,
    policy,
    runners: runners.value,
    openCompletions: open.value,
  });
  return choice.type === "desktop"
    ? { type: "desktop", choice }
    : { type: "cloud", reason: choice.reason };
};

/** Both desktop attempts share one budget, including target selection. */
const completionBudget = (
  deps: CustomerCompletionDeps,
  deadlineMs: number | undefined,
) => {
  const start = deps.now();
  const wholeDeadline =
    deadlineMs === undefined ? Infinity : start + deadlineMs;
  const desktopDeadline =
    start + Math.min(deps.answerMs, (deadlineMs ?? Infinity) / 2);
  return {
    desktopDeadline,
    canStartDesktop: () =>
      wholeDeadline - deps.now() >= MIN_DESKTOP_REMAINING_MS,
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

const desktopRecord = (
  actionKind: ActionKind,
  choice: Extract<DesktopChoice, { type: "desktop" }>,
  runId: string,
): AIExecutionRecord => ({
  target: "desktop",
  actionKind,
  harness: choice.harness.id,
  model: choice.model,
  desktopId: choice.desktopId,
  runId,
});

const cloudRecord = (
  options: OwnedOptions,
  reason: FallbackReason,
): AIExecutionRecord => ({
  target: "cloud",
  actionKind: options.admission.actionKind,
  model: options.modelId ?? options.task,
  fallbackReason: reason,
});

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
  const budget = completionBudget(deps, options.deadlineMs);
  const decided = await withGenerationDeadline(
    { deadlineMs: budget.cloudDeadline() },
    async () => await decide(deps, options),
  );
  if (decided.type === "desktop") {
    const answered = await runOnDesktopWithRecord({
      deps,
      options,
      choice: decided.choice,
      outputSchema: null,
      budget,
    });
    if (answered.type === "answer") {
      return {
        text: answered.result.value,
        execution: desktopRecord(
          options.admission.actionKind,
          decided.choice,
          answered.result.runId,
        ),
      };
    }
    stopOnFallback(deps, answered.reason);
    return {
      text: await deps.generateText({
        ...options,
        deadlineMs: budget.cloudDeadline(),
      }),
      execution: cloudRecord(options, answered.reason),
    };
  }
  return {
    text: await deps.generateText({
      ...options,
      deadlineMs: budget.cloudDeadline(),
    }),
    execution: cloudRecord(options, decided.reason),
  };
};

/**
 * The fallbacks that end a computer's part in a request: it refused, its
 * harness hit its limit, or it stopped answering. A busy computer or one
 * answer that did not fit the schema ends only that call.
 */
const STOPS_THE_COMPUTER: ReadonlySet<FallbackReason> = new Set([
  "desktop_refused",
  "harness_limited",
  "desktop_not_connected",
]);

const stopOnFallback = (
  deps: CustomerCompletionDeps,
  reason: FallbackReason,
) => {
  if (STOPS_THE_COMPUTER.has(reason)) {
    deps.session?.stop(reason);
  }
};

/**
 * One request that asks the model several times. Its first call picks the
 * place: the member's computer (one computer and harness) or the cloud. Later
 * calls keep that place; once the computer stops serving the request, the
 * rest go to the cloud, never to a second computer.
 */
export type CompletionSession = {
  /** The request's place, chosen once by `choose`. */
  place: (choose: () => Promise<Decided>) => Promise<Decided>;
  /** The computer stopped serving this request. */
  stop: (reason: FallbackReason) => void;
  /** One call finished, with where it ran. */
  record: (execution: AIExecutionRecord) => void;
  /** Where the request's calls ran so far; null before any call. */
  ranOn: () => AIRanOnAcrossCalls | null;
  /** Every call's record, in the order the calls finished. */
  executions: () => readonly AIExecutionRecord[];
};

export const createCompletionSession = (): CompletionSession => {
  // Read after each await: another call of the request may stop the
  // computer while this one waits for the place.
  const state: {
    chosen: Promise<Decided> | null;
    stopped: FallbackReason | null;
  } = { chosen: null, stopped: null };
  const executions: AIExecutionRecord[] = [];
  const stoppedPlace = (): Decided | null =>
    state.stopped === null ? null : { type: "cloud", reason: state.stopped };
  return {
    place: async (choose) => {
      const before = stoppedPlace();
      if (before !== null) {
        return before;
      }
      state.chosen ??= choose();
      const decided = await state.chosen;
      return stoppedPlace() ?? decided;
    },
    stop: (reason) => {
      state.stopped ??= reason;
    },
    record: (execution) => {
      executions.push(execution);
    },
    ranOn: () => ranOnAcrossCalls(executions),
    executions: () => executions,
  };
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
  const budget = completionBudget(deps, options.deadlineMs);
  const decided = await withGenerationDeadline(
    { deadlineMs: budget.cloudDeadline() },
    async () => await decide(deps, options),
  );
  if (decided.type === "cloud") {
    return {
      object: await deps.generateObject({
        ...options,
        deadlineMs: budget.cloudDeadline(),
      }),
      execution: cloudRecord(options, decided.reason),
    };
  }
  const jsonSchema = toTanStackValibotSchema(options.outputSchema)[
    "~standard"
  ].jsonSchema.input({ target: "draft-07" });
  type Attempt =
    | { type: "valid"; object: v.InferOutput<TSchema>; runId: string }
    | { type: "invalid"; text: string; problem: string }
    | { type: "fallback"; reason: FallbackReason };
  const attempt = async (messages: ModelMessage[]): Promise<Attempt> => {
    const answered = await runOnDesktopWithRecord({
      deps,
      options: { ...options, messages },
      choice: decided.choice,
      outputSchema: jsonSchema,
      budget,
    });
    if (answered.type === "fallback") {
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
  const asked = completionMessages(options);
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
          decided.choice,
          settled.runId,
        ),
      };
    case "fallback":
      stopOnFallback(deps, settled.reason);
      return {
        object: await deps.generateObject({
          ...options,
          deadlineMs: budget.cloudDeadline(),
        }),
        execution: cloudRecord(options, settled.reason),
      };
    case "invalid":
      break;
    default:
      settled satisfies never;
      return panic("Unknown structured completion attempt");
  }
  return {
    object: await deps.generateObject({
      ...options,
      deadlineMs: budget.cloudDeadline(),
    }),
    execution: cloudRecord(options, "invalid_result"),
  };
};

type RecordedAnswer =
  | { type: "answer"; result: DesktopResult<string> }
  | { type: "fallback"; reason: FallbackReason };

const runOnDesktopWithRecord = async ({
  deps,
  options,
  choice,
  outputSchema,
  budget,
}: {
  deps: CustomerCompletionDeps;
  options: OwnedOptions;
  choice: Extract<DesktopChoice, { type: "desktop" }>;
  outputSchema: Readonly<Record<string, unknown>> | null;
  budget: ReturnType<typeof completionBudget>;
}): Promise<RecordedAnswer> => {
  const { admission } = options;
  if (admission.userId === null) {
    return { type: "fallback", reason: "no_acting_member" };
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
  const timeoutMs = Math.floor(budget.desktopDeadline - deps.now());
  if (timeoutMs <= 0 || !budget.canStartDesktop()) {
    return { type: "fallback", reason: "desktop_refused" };
  }
  const answered = await withTimeout(
    async (signal) =>
      await runOnDesktop({
        deps,
        owner,
        choice,
        instructions: options.system ?? "",
        messages: completionMessages(options),
        outputSchema,
        signal: AbortSignal.any([
          admission.signal,
          signal,
          ...(options.abortSignal === undefined ? [] : [options.abortSignal]),
        ]),
        desktopDeadline: budget.desktopDeadline,
      }),
    { label: DESKTOP_DEADLINE_LABEL, timeoutMs },
  ).catch((error: unknown): DesktopAnswer => {
    if (callerAborted()) {
      throw new CompletionCancelledError();
    }
    if (TimeoutError.is(error) && error.label === DESKTOP_DEADLINE_LABEL) {
      return { type: "fallback", reason: "desktop_refused" };
    }
    throw error;
  });
  if (answered.type === "fallback") {
    return answered;
  }
  options.analytics?.captureDesktopGeneration?.({
    harness: choice.harness.id,
    model: choice.model,
    latencyMs: answered.latencyMs,
  });
  return {
    type: "answer",
    result: {
      value: answered.text,
      harness: choice.harness.id,
      runId: answered.runId,
    },
  };
};
