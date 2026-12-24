import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_SEND_REFUSAL,
} from "@stll/api-contract/chat-queue";
import { CHAT_RUN_TARGET_KIND } from "@stll/api-contract/chat-run-target";
import { mapWithConcurrency } from "@stll/concurrency";

import {
  holdChatQueueOfUnavailableMember,
  readDueChatQueueHead,
  sweepComputerAwayThreads,
  sweepThreadsWithDueChatQueue,
} from "@/api/db/root";
import { agUiSendMessageBodySchema } from "@/api/handlers/chat/chat-schema";
import {
  type LocalRunRoute,
  type LocalRunTarget,
  routeWaitsForComputer,
} from "@/api/handlers/chat/local-run-route";
import { parseQueuedChatSend } from "@/api/handlers/chat/queue/chat-queue-store";
import type sendMessage from "@/api/handlers/chat/send-message";
import { QUEUE_READING_ROLES } from "@/api/handlers/chat/thread-shares/reader-view";
import { createResponseSet } from "@/api/http/context";
import { status, unwrapStatus } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { readLocalRunApprovalCeiling } from "@/api/lib/chat/local-run-approval-ceiling";
import { chatRunTargetOf, turnRunTarget } from "@/api/lib/chat/run-target";
import { resolveServerStartedMember } from "@/api/lib/chat/server-started-member";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import {
  type ChatQueueHoldWrite,
  holdDueChatQueueOnTx,
  readDrainableChatQueueHeadOnTx,
  releaseComputerAwayHoldOfHeadOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/** Threads one sweep visits; a larger backlog continues on the next sweep. */
const SWEEP_BATCH_SIZE = 25;
const SWEEP_CONCURRENCY = 2;
/** How often every API task looks for a queue whose ring was lost. */
export const CHAT_QUEUE_SWEEP_INTERVAL_MS = 15_000;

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
  /** Ends sends this process starts when it stops. */
  signal: AbortSignal;
  /** The clock this drainer uses. */
  now: () => Date;
};

/** What one attempt to send a thread's next queued message did. */
export type ChatQueueSendOutcome =
  | { type: "started" }
  | { type: "not-due" }
  | { type: "held"; reason: string }
  | { type: "retry-later" };

/** What a refused send means for the queue, from its status and code. */
export const queueDispositionOfRefusal = (
  answer: unknown,
):
  | { type: "not-due" }
  | { type: "retry-later" }
  | { type: "hold-usage" }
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
  if (statusCode !== undefined && TRANSIENT_SEND_STATUSES.has(statusCode)) {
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
  caller: { safeDb: Parameters<typeof readLocalRunApprovalCeiling>[0] };
  head: { id: SafeId<"chatMessage">; revision: number };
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
  caller,
  head,
  owner,
  threadId,
  write,
}: {
  caller: ResolvedServerStartedMember["caller"];
  head: { id: SafeId<"chatQueuedMessage">; revision: number };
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

/**
 * Send the thread's next queued message as the member who queued it, once:
 * the server's only way to start a chat turn without a request. Nothing is
 * stored before the send's own acceptance takes the message from the queue,
 * so a sender that loses a race or dies leaves the message queued; a refusal
 * before acceptance holds the queue with its reason, except one that may
 * pass on its own (admission, an outage), which the sweep retries.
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
  const { caller, request } = member.value;
  // The member's own connection reads the head: a thread no longer theirs,
  // or a matter they lost, shows them nothing to send.
  const gate = await caller.safeDb(async (tx) => {
    if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
      return { type: "thread-unavailable" } as const;
    }
    const read = await readDrainableChatQueueHeadOnTx({ threadId, tx });
    if (read.type === "not-due") {
      return read;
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
    return { type: "retry-later" };
  }
  if (gate.value.type === "thread-unavailable") {
    // The member can no longer see the thread (a matter they lost): hold
    // it rather than proving them again on every sweep.
    return await holdUnavailable();
  }
  if (gate.value.type === "not-due") {
    return { type: "not-due" };
  }
  const { head, threadRunTarget } = gate.value;
  const heldComputerAway = gate.value.type === "computer-away";
  const send = parseQueuedChatSend(head.request);
  // A message queued without a target (the phone's, one queued before sends
  // named theirs) runs where the thread runs now: it waits for the thread's
  // computer below, and the turn is placed there rather than left to guess.
  const placed = await turnRunTarget({
    readApprovalCeiling: async () =>
      await readLocalRunApprovalCeiling(caller.safeDb, owner.organizationId),
    send,
    thread: threadRunTarget,
  });
  if (placed.isErr()) {
    observeFailure(placed.error, {
      sink: queuedSendFailed,
      ctx: { feature: "chat.queue", step: "run-target", threadId },
    });
    return { type: "retry-later" };
  }
  const { runTarget } = placed.value;
  // Every refusal below was met outside the thread lock: it holds the queue
  // only while this message is still the due head, so a pause, an edit or a
  // turn since then stands.
  const hold = async (
    write: ChatQueueHoldWrite,
  ): Promise<ChatQueueSendOutcome> =>
    await holdDueChatQueue({
      caller,
      head: { id: head.id, revision: head.revision },
      owner,
      threadId,
      write,
    });

  if (runTarget.kind !== CHAT_RUN_TARGET_KIND.cloud) {
    const route = await dependencies.routeLocalRun({
      owner: {
        organizationId: caller.session.activeOrganizationId,
        userId: caller.user.id,
      },
      target: runTarget,
    });
    if (Result.isError(route)) {
      return { type: "retry-later" };
    }
    if (routeWaitsForComputer(route.value)) {
      return heldComputerAway
        ? { type: "held", reason: CHAT_QUEUE_HOLD_REASON.computerAway }
        : await hold({ reason: CHAT_QUEUE_HOLD_REASON.computerAway });
    }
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

  const runId = Bun.randomUUIDv7();
  const forwardedProps = { ...send, threadId, runId };
  const body = v.safeParse(agUiSendMessageBodySchema, {
    threadId,
    runId,
    state: {},
    messages: [{ id: send.message.id, role: send.message.role }],
    tools: [],
    context: [],
    forwardedProps,
  });
  if (!body.success) {
    return await hold({
      reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
      queuedMessageId: head.id,
      refusalCode: CHAT_QUEUE_SEND_REFUSAL.refused,
    });
  }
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
    headers: {},
    status,
    ...caller,
    session: {
      ...caller.session,
      serverStartedTurn: {
        type: "queue",
        queuedMessageId: head.id,
        revision: head.revision,
        placement: placed.value,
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
  const refusal = queueDispositionOfRefusal(answer);
  switch (refusal.type) {
    case "not-due":
      return { type: "not-due" };
    case "retry-later":
      return { type: "retry-later" };
    case "hold-usage":
      return await hold({ reason: CHAT_QUEUE_HOLD_REASON.usageLimit });
    case "hold-refused":
      return await hold({
        reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
        queuedMessageId: head.id,
        refusalCode: refusal.code,
      });
    default:
      refusal satisfies never;
      return panic("Unhandled queued send refusal");
  }
};

/**
 * This process's queue sender: drains a rung thread at most once at a time
 * here (another task draining the same thread serializes on its lock), and
 * sweeps due queues plus `computer-away` queues (walking a per-process cursor
 * so still-waiting threads never hide later ones).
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
    }
  };
  const sweep = async (): Promise<void> => {
    if (dependencies.signal.aborted) {
      return;
    }
    const threads = await sweepThreadsWithDueChatQueue(SWEEP_BATCH_SIZE);
    const computerAway = await sweepComputerAwayThreads({
      afterThreadId: afterComputerAwayThreadId,
      limit: SWEEP_BATCH_SIZE,
    });
    afterComputerAwayThreadId =
      computerAway.length < SWEEP_BATCH_SIZE
        ? null
        : (computerAway.at(-1) ?? null);
    const dueThreads = [...new Set([...threads, ...computerAway])];
    await mapWithConcurrency({
      items: dueThreads,
      limit: SWEEP_CONCURRENCY,
      operation: async (threadId) => {
        await drain(threadId);
        return 1;
      },
    });
  };
  return { drain, sweep };
};
