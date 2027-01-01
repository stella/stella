import { panic, Result } from "better-result";
import * as v from "valibot";

import { CHAT_COMMAND_ID_HEADER } from "@stll/api-contract/chat-command";
import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_SEND_REFUSAL,
} from "@stll/api-contract/chat-queue";
import { CHAT_RUN_TARGET_KIND } from "@stll/api-contract/chat-run-target";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";
import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";
import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract/error";
import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/refusal-constants";
import { mapWithConcurrency } from "@stll/concurrency";

import {
  holdChatQueueOfUnavailableMember,
  readDueChatQueueHead,
  sweepComputerAwayThreads,
  sweepThreadsWithDueChatQueue,
} from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  agUiSendMessageBodySchema,
  type QueuedChatSend,
} from "@/api/handlers/chat/chat-schema";
import {
  type LocalRunRoute,
  type LocalRunTarget,
  routeWaitsForComputer,
} from "@/api/handlers/chat/local-run-route";
import { parseQueuedChatSend } from "@/api/handlers/chat/queue/chat-queue-store";
import {
  placeQueuedSend,
  type QueuedSendPlace,
} from "@/api/handlers/chat/queue/queued-send-place";
import type sendMessage from "@/api/handlers/chat/send-message";
import { QUEUE_READING_ROLES } from "@/api/handlers/chat/thread-shares/reader-view";
import { createResponseSet } from "@/api/http/context";
import { status, unwrapStatus } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { ringChatQueue } from "@/api/lib/chat/chat-queue-doorbell";
import { readLocalRunSettings } from "@/api/lib/chat/local-run-settings";
import { chatRunTargetOf } from "@/api/lib/chat/run-target";
import { resolveServerStartedMember } from "@/api/lib/chat/server-started-member";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import {
  type ChatQueueHoldWrite,
  type DueQueuedChatMessage,
  expiredComputerWaitHold,
  holdDueChatQueueOnTx,
  type QueuedChatHead,
  readDrainableChatQueueHeadOnTx,
  releaseComputerAwayHoldOfHeadOnTx,
} from "@/api/lib/db/chat-queue-gate";
import type { MemberRunner, RunOwner } from "@/api/lib/desktop-runner/store";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/** Threads one sweep visits; a larger backlog continues on the next sweep. */
const SWEEP_BATCH_SIZE = 25;
const SWEEP_CONCURRENCY = 2;
/** How often every API task looks for a queue whose ring was lost. */
export const CHAT_QUEUE_SWEEP_INTERVAL_MS = 15_000;
/**
 * How often every API task checks `computer-away` queues. A runner's harness
 * report rings its waiting threads immediately; this slower sweep only catches
 * a lost event or a thread that became cloud-eligible without one.
 */
export const CHAT_QUEUE_COMPUTER_AWAY_SWEEP_INTERVAL_MS = 60_000;

/** A step of sending a queued message failed; the sweep tries it again. */
const queuedSendFailed = failureSink({
  event: "chat.queue.send_failed",
  expected: [],
});

/** Statuses after which the queue simply tries again later. */
const TRANSIENT_SEND_STATUSES: ReadonlySet<number> = new Set([429, 503]);
const USAGE_LIMIT_STATUS = 402;

type SendHandler = (typeof sendMessage)["handler"];
type SendContext = Parameters<SendHandler>[0];

export type ChatQueueDrainDependencies = {
  /** The send route's checked handler: every check a request passes runs. */
  send: SendHandler;
  /** Where a local turn would run now; waiting routes keep or set computer-away. */
  routeLocalRun: (args: {
    owner: { organizationId: SafeId<"organization">; userId: SafeId<"user"> };
    target: LocalRunTarget;
  }) => Promise<Result<LocalRunRoute, unknown>>;
  /** The member's computers, connected or not, most recently seen first. */
  readMemberRunners: (
    owner: RunOwner,
  ) => Promise<Result<readonly MemberRunner[], unknown>>;
  /** Ends sends this process starts when it stops. */
  signal: AbortSignal;
};

/** What one attempt to send a thread's next queued message did. */
export type ChatQueueSendOutcome =
  | { type: "started" }
  | { type: "not-due" }
  | { type: "head-changed" }
  | { type: "place-changed" }
  | { type: "held"; reason: string }
  | { type: "retry-later" };

/** What a refused send means for the queue, from its status and code. */
export const queueDispositionOfRefusal = (
  answer: unknown,
):
  | { type: "not-due" }
  | { type: "retry-later" }
  | { type: "hold-usage" }
  | { type: "place-changed" }
  | { type: "hold-refused"; code: string } => {
  const { code: statusCode, value } = unwrapStatus(answer);
  const code =
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "string"
      ? value.code
      : undefined;
  if (code === CHAT_QUEUE_ERROR_CODE.notDue) {
    return { type: "not-due" };
  }
  // The queue places no message above the limit, so the limit was lowered
  // since: the message is placed again, within the lowered one.
  if (code === CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit) {
    return { type: "place-changed" };
  }
  // The chat changed between the send's read of it and its acceptance: the
  // next try reads the chat as it is then.
  if (
    code === CHAT_HISTORY_CHANGED_ERROR_CODE ||
    (statusCode !== undefined && TRANSIENT_SEND_STATUSES.has(statusCode))
  ) {
    return { type: "retry-later" };
  }
  if (statusCode === USAGE_LIMIT_STATUS) {
    return { type: "hold-usage" };
  }
  return {
    type: "hold-refused",
    code: code ?? CHAT_QUEUE_SEND_REFUSAL.refused,
  };
};

const releaseHeldComputerAway = async ({
  caller,
  head,
  owner,
  threadId,
}: {
  caller: { safeDb: Parameters<typeof readLocalRunSettings>[0] };
  head: DueQueuedChatMessage;
  owner: { organizationId: SafeId<"organization">; userId: SafeId<"user"> };
  threadId: SafeId<"chatThread">;
}): Promise<"released" | "not-due" | "retry-later"> => {
  const released = await caller.safeDb(async (tx) =>
    (await lockChatThreadForTurnOnTx({ threadId, tx }))
      ? await releaseComputerAwayHoldOfHeadOnTx({ head, threadId, tx })
      : ("not-due" as const),
  );
  if (released.isErr()) {
    observeFailure(released.error, {
      sink: queuedSendFailed,
      ctx: { feature: "chat.queue", step: "release-computer-away", threadId },
    });
    return "retry-later";
  }
  if (released.value !== "released") {
    return "not-due";
  }
  await announceChatQueueChange({
    ...owner,
    roles: QUEUE_READING_ROLES,
    threadIds: [threadId],
  });
  return "released";
};

const holdDueChatQueue = async ({
  allowComputerAway = false,
  caller,
  head,
  owner,
  threadId,
  write,
}: {
  allowComputerAway?: boolean;
  caller: { safeDb: Parameters<typeof readLocalRunSettings>[0] };
  head: DueQueuedChatMessage;
  owner: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
  };
  threadId: SafeId<"chatThread">;
  write: ChatQueueHoldWrite;
}): Promise<ChatQueueSendOutcome> => {
  const held = await caller.safeDb(
    async (tx) =>
      await holdDueChatQueueOnTx({
        allowComputerAway,
        head,
        hold: write,
        threadId,
        tx,
      }),
  );
  if (held.isErr()) {
    observeFailure(held.error, {
      sink: queuedSendFailed,
      ctx: { feature: "chat.queue", step: "hold", threadId },
    });
    return { type: "retry-later" };
  }
  if (held.value !== "held") {
    return { type: "not-due" };
  }
  await announceChatQueueChange({
    ...owner,
    roles: QUEUE_READING_ROLES,
    threadIds: [threadId],
  });
  return { type: "held", reason: write.reason };
};

type ResolvedSender = Extract<
  Extract<
    Awaited<ReturnType<typeof resolveServerStartedMember>>,
    { status: "ok" }
  >["value"],
  { type: "member" }
>;

/**
 * Lock the thread under the resolved sender's own connection and verify that
 * the head is still the exact message and sender we resolved for. If the head
 * was cancelled or reordered since `readDueChatQueueHead`, returns
 * `head-changed` without exposing the sender so nothing can be sent as the
 * previous owner.
 */
const readVerifiedHeadForSender = async ({
  forMessageId,
  forUserId,
  sender,
  threadId,
}: {
  forMessageId: SafeId<"chatMessage">;
  forUserId: SafeId<"user">;
  sender: ResolvedSender;
  threadId: SafeId<"chatThread">;
}) => {
  const gate = await sender.caller.safeDb(async (tx) => {
    if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
      return { type: "thread-unavailable" } as const;
    }
    const read = await readDrainableChatQueueHeadOnTx({ threadId, tx });
    if (read.type === "not-due") {
      return read;
    }
    if (read.head.id !== forMessageId || read.head.userId !== forUserId) {
      return { type: "head-changed" } as const;
    }
    const thread = await tx.query.chatThreads.findFirst({
      where: { id: { eq: threadId } },
      columns: { chatLocalRunTarget: true, chatCloudApprovals: true },
    });
    if (thread === undefined) {
      return panic("The thread locked in this transaction has no row");
    }
    return {
      ...read,
      threadRunTarget: chatRunTargetOf(thread),
    };
  });
  if (gate.isErr()) {
    observeFailure(gate.error, {
      sink: queuedSendFailed,
      ctx: { feature: "chat.queue", step: "gate", threadId },
    });
    return { type: "retry-later" } as const;
  }
  switch (gate.value.type) {
    case "thread-unavailable":
    case "not-due":
    case "head-changed":
      return gate.value;
    case "due":
    case "computer-away":
      return {
        type: "ready" as const,
        caller: sender.caller,
        request: sender.request,
        head: gate.value.head,
        heldComputerAway: gate.value.type === "computer-away",
        threadRunTarget: gate.value.threadRunTarget,
      };
    default:
      gate.value satisfies never;
      return panic("Unhandled chat queue gate outcome");
  }
};

/**
 * The request the send route reads for a queued message, in a run of its own.
 * It names no place: the turn carries its placement, and a target named here
 * would be stored on the thread, over what the member chose since.
 */
export const queuedSendBody = (
  { runTarget: _placed, shownPlace: _shown, ...send }: QueuedChatSend,
  threadId: SafeId<"chatThread">,
) => {
  const runId = Bun.randomUUIDv7();
  return v.safeParse(agUiSendMessageBodySchema, {
    threadId,
    runId,
    state: {},
    messages: [{ id: send.message.id, role: send.message.role }],
    tools: [],
    context: [],
    forwardedProps: {
      ...send,
      expectedThread: CHAT_THREAD_EXPECTATION.stored,
      threadId,
      runId,
    },
  });
};

type ReadyQueuedSend =
  /** No computer is waited for: the place takes the turn, or refuses it. */
  | {
      type: "ready";
      place: Exclude<QueuedSendPlace, { type: "computer-away" }>;
    }
  | { type: "stopped"; outcome: ChatQueueSendOutcome };

/**
 * Whether the head can be sent to its place now, or why it waits. A member
 * whose own-computer feature is off is not held here: the send refuses the
 * message with its reason.
 */
const checkLocalRunBeforeDrain = async ({
  caller,
  dependencies,
  head,
  heldComputerAway,
  hold,
  loadLocalRunSettings,
  owner,
  place,
  threadId,
}: {
  caller: ResolvedSender["caller"];
  dependencies: ChatQueueDrainDependencies;
  head: QueuedChatHead;
  heldComputerAway: boolean;
  hold: (
    write: ChatQueueHoldWrite,
    allowComputerAway?: boolean,
  ) => Promise<ChatQueueSendOutcome>;
  loadLocalRunSettings: () => ReturnType<typeof readLocalRunSettings>;
  owner: { organizationId: SafeId<"organization">; userId: SafeId<"user"> };
  /** Where the message runs now, as `placeQueuedSend` placed it. */
  place: QueuedSendPlace;
  threadId: SafeId<"chatThread">;
}): Promise<ReadyQueuedSend> => {
  if (
    place.type === "refused" ||
    (place.type === "placed" &&
      (place.placement.runTarget.kind === CHAT_RUN_TARGET_KIND.cloud ||
        !isFeatureEnabled(
          caller.featureAccessSnapshot,
          DESKTOP_RUNNER_FEATURE_ID,
          owner,
        )))
  ) {
    return { type: "ready", place };
  }
  const stopped = (outcome: ChatQueueSendOutcome): ReadyQueuedSend => ({
    type: "stopped",
    outcome,
  });
  const localRunSettings = await loadLocalRunSettings();
  if (localRunSettings.isErr()) {
    observeFailure(localRunSettings.error, {
      sink: queuedSendFailed,
      ctx: { feature: "chat.queue", step: "local-run-settings", threadId },
    });
    return stopped({ type: "retry-later" });
  }
  if (localRunSettings.value.policy === "off") {
    return stopped(
      await hold(
        refusedHold(head.id, CHAT_LOCAL_RUN_REFUSAL.organizationOff),
        heldComputerAway,
      ),
    );
  }
  if (place.type === "placed") {
    const { runTarget } = place.placement;
    if (runTarget.kind === CHAT_RUN_TARGET_KIND.cloud) {
      return { type: "ready", place };
    }
    const route = await dependencies.routeLocalRun({
      owner,
      target: runTarget,
    });
    if (Result.isError(route)) {
      return stopped({ type: "retry-later" });
    }
    if (!routeWaitsForComputer(route.value)) {
      return { type: "ready", place };
    }
  }
  // A hold an older server placed has not started the message's wait yet.
  return stopped(
    heldComputerAway && head.computerWait === "running"
      ? { type: "held", reason: CHAT_QUEUE_HOLD_REASON.computerAway }
      : await hold(
          { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
          heldComputerAway,
        ),
  );
};

/** Read the organization's local run settings at most once per drain pass. */
const createLocalRunSettingsLoader = (
  safeDb: SafeDb,
  organizationId: SafeId<"organization">,
) => {
  let cached: Awaited<ReturnType<typeof readLocalRunSettings>> | undefined;
  return async () => {
    if (cached !== undefined) {
      return cached;
    }
    const loaded = await readLocalRunSettings(safeDb, organizationId);
    cached = loaded;
    return loaded;
  };
};

const refusedHold = (
  queuedMessageId: SafeId<"chatMessage">,
  refusalCode: string,
): ChatQueueHoldWrite => ({
  reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
  queuedMessageId,
  refusalCode,
});

/**
 * Send the thread's next queued message as the member who queued it, once.
 * For an unheld queue nothing is stored before the send's own acceptance takes
 * the message; for a `computer-away` hold whose route no longer waits, the
 * drain clears that hold under the thread lock right before calling send. A
 * sender that loses a race or dies leaves the message queued; a refusal before
 * acceptance holds the queue with its reason, except one that may pass on its
 * own (admission, an outage, a chat that changed meanwhile), which the sweep
 * retries.
 */
const sendNextQueuedChatMessage = async ({
  dependencies,
  threadId,
}: {
  dependencies: ChatQueueDrainDependencies;
  threadId: SafeId<"chatThread">;
}): Promise<ChatQueueSendOutcome> => {
  const due = await readDueChatQueueHead(threadId);
  if (due === null) {
    return { type: "not-due" };
  }
  const member = await resolveServerStartedMember({
    organizationId: due.organizationId,
    userId: due.userId,
    work: { type: "queued-send", threadId, queuedMessageId: due.id },
    signal: dependencies.signal,
  });
  if (Result.isError(member)) {
    observeFailure(member.error, {
      sink: queuedSendFailed,
      ctx: { feature: "chat.queue", step: "member", threadId },
    });
    return { type: "retry-later" };
  }
  const owner = { organizationId: due.organizationId, userId: due.userId };
  const holdUnavailable = async (): Promise<ChatQueueSendOutcome> => {
    await holdChatQueueOfUnavailableMember({
      head: { id: due.id, revision: due.revision },
      threadId,
    });
    await announceChatQueueChange({
      ...owner,
      roles: QUEUE_READING_ROLES,
      threadIds: [threadId],
    });
    return { type: "held", reason: CHAT_QUEUE_HOLD_REASON.sendRefused };
  };
  if (member.value.type === "unavailable") {
    return await holdUnavailable();
  }
  const verified = await readVerifiedHeadForSender({
    forMessageId: due.id,
    forUserId: due.userId,
    sender: member.value,
    threadId,
  });
  switch (verified.type) {
    case "retry-later":
      return { type: "retry-later" };
    case "thread-unavailable":
      // The member can no longer see the thread (a matter they lost): hold
      // it rather than proving them again on every sweep.
      return await holdUnavailable();
    case "not-due":
      return { type: "not-due" };
    case "head-changed":
      return { type: "head-changed" };
    case "ready":
      break;
    default:
      verified satisfies never;
      return panic("Unhandled verified head outcome");
  }
  const { caller, head, heldComputerAway, request, threadRunTarget } = verified;
  // Every hold below was decided outside the thread lock: it is placed only
  // while this message is still the due head, so a pause, an edit or a turn
  // since then stands.
  const hold = async (
    write: ChatQueueHoldWrite,
    allowComputerAway = false,
  ): Promise<ChatQueueSendOutcome> =>
    await holdDueChatQueue({
      allowComputerAway,
      caller,
      head: { id: head.id, revision: head.revision },
      owner,
      threadId,
      write,
    });
  // Whether the computer is back by now does not matter: an expired message
  // goes only on the member's click.
  if (head.computerWait === "expired") {
    return await hold(expiredComputerWaitHold(head.id), heldComputerAway);
  }
  const send = parseQueuedChatSend(head.request);
  const loadLocalRunSettings = createLocalRunSettingsLoader(
    caller.safeDb,
    owner.organizationId,
  );
  const placed = await placeQueuedSend({
    accepted: head.acceptedApprovals,
    caller,
    owner,
    readApprovalCeiling: async () =>
      (await loadLocalRunSettings()).map(({ maxApprovals }) => maxApprovals),
    readMemberRunners: dependencies.readMemberRunners,
    send,
    shownPlace: send.shownPlace,
    thread: threadRunTarget,
  });
  if (placed.isErr()) {
    observeFailure(placed.error, {
      sink: queuedSendFailed,
      ctx: { feature: "chat.queue", step: "run-target", threadId },
    });
    return { type: "retry-later" };
  }
  const ready = await checkLocalRunBeforeDrain({
    caller,
    dependencies,
    head,
    heldComputerAway,
    hold,
    loadLocalRunSettings,
    owner,
    place: placed.value,
    threadId,
  });
  if (ready.type === "stopped") {
    return ready.outcome;
  }
  const { place } = ready;
  if (place.type === "refused") {
    return await hold(refusedHold(head.id, place.code), heldComputerAway);
  }
  if (heldComputerAway) {
    const released = await releaseHeldComputerAway({
      caller,
      head: { id: head.id, revision: head.revision },
      owner,
      threadId,
    });
    if (released !== "released") {
      return { type: released };
    }
  }

  const body = queuedSendBody(send, threadId);
  if (!body.success) {
    return await hold(refusedHold(head.id, CHAT_QUEUE_SEND_REFUSAL.refused));
  }
  const placeObservation: { outcome: "unchanged" | "changed" } = {
    outcome: "unchanged",
  };
  const context = {
    request,
    server: null,
    path: new URL(request.url).pathname,
    route: "/chat",
    routeEntry: undefined,
    set: createResponseSet(),
    params: {},
    query: {},
    body: body.output,
    headers: { [CHAT_COMMAND_ID_HEADER]: head.id },
    status,
    ...caller,
    session: {
      ...caller.session,
      serverStartedTurn: {
        type: "queue",
        queuedMessageId: head.id,
        revision: head.revision,
        placement: place.placement,
        onPlaceChanged: () => {
          placeObservation.outcome = "changed";
        },
      },
    },
  } satisfies SendContext;
  const answer = await dependencies.send(context);
  const delivered = unwrapStatus(answer).value;
  if (delivered instanceof Response) {
    // Nobody watches this turn here: its producer keeps writing the run's
    // log, and pages join it like any turn they did not start.
    await delivered.body?.cancel();
    return { type: "started" };
  }
  if (placeObservation.outcome === "changed") {
    return { type: "place-changed" };
  }
  const refusal = queueDispositionOfRefusal(answer);
  switch (refusal.type) {
    case "not-due":
    case "retry-later":
    case "place-changed":
      return refusal;
    case "hold-usage":
      return await hold({ reason: CHAT_QUEUE_HOLD_REASON.usageLimit });
    case "hold-refused":
      return await hold(refusedHold(head.id, refusal.code));
    default:
      refusal satisfies never;
      return panic("Unhandled queued send refusal");
  }
};

/**
 * This process's queue sender: drains a rung thread at most once at a time
 * here (another task draining the same thread serializes on its lock), and
 * sweeps due queues plus `computer-away` queues (walking a per-process cursor
 * so still-waiting threads never hide later ones). The second sweep is also
 * what holds a queue left with messages that waited too long for their
 * computer alone.
 */
export const createChatQueueDrainer = (
  dependencies: ChatQueueDrainDependencies,
) => {
  const draining = new Set<SafeId<"chatThread">>();
  let afterComputerAwayThreadId: SafeId<"chatThread"> | null = null;
  const drain = async (threadId: SafeId<"chatThread">): Promise<void> => {
    if (draining.has(threadId)) {
      return;
    }
    draining.add(threadId);
    const sent = await Result.tryPromise(
      async () => await sendNextQueuedChatMessage({ dependencies, threadId }),
    );
    draining.delete(threadId);
    if (Result.isError(sent)) {
      observeFailure(sent.error, {
        sink: queuedSendFailed,
        ctx: { feature: "chat.queue", step: "drain", threadId },
      });
      return;
    }
    if (
      !dependencies.signal.aborted &&
      (sent.value.type === "head-changed" ||
        sent.value.type === "place-changed")
    ) {
      ringChatQueue(threadId);
    }
  };
  const drainBatch = async (threads: SafeId<"chatThread">[]): Promise<void> => {
    await mapWithConcurrency({
      items: threads,
      limit: SWEEP_CONCURRENCY,
      operation: async (threadId) => {
        if (dependencies.signal.aborted) {
          return 0;
        }
        await drain(threadId);
        return 1;
      },
    });
  };
  const sweep = async (): Promise<void> => {
    if (dependencies.signal.aborted) {
      return;
    }
    const threads = await sweepThreadsWithDueChatQueue(SWEEP_BATCH_SIZE);
    await drainBatch(threads);
  };
  const sweepComputerAway = async (): Promise<void> => {
    if (dependencies.signal.aborted) {
      return;
    }
    // Ask for one extra row so an exact multiple of SWEEP_BATCH_SIZE resets
    // the cursor immediately instead of spending a later empty round.
    const rows = await sweepComputerAwayThreads({
      afterThreadId: afterComputerAwayThreadId,
      limit: SWEEP_BATCH_SIZE + 1,
    });
    const hasMore = rows.length > SWEEP_BATCH_SIZE;
    const batch = hasMore ? rows.slice(0, SWEEP_BATCH_SIZE) : rows;
    afterComputerAwayThreadId = hasMore ? (batch.at(-1) ?? null) : null;
    await drainBatch(batch);
  };
  return { drain, sweep, sweepComputerAway };
};
